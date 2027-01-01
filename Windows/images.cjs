'use strict';

const fs=require('node:fs');
const fsp=fs.promises;
const path=require('node:path');
const {execFile}=require('node:child_process');
const {createHash,randomUUID}=require('node:crypto');
const {cleanName,entry,readMetadata,rules,nameQuant,configuredQuant}=require('./model-metadata.cjs');
const {localPath}=require('./discovery.cjs');
const {imageSizeChoices,createModelDisplay}=require('./model-display.js');
const {displayTitle}=createModelDisplay(rules);
const {ReplyUsage}=require('./usage.cjs');
const {tensorHeader,json,local,store}=require('./engines.cjs');

const backends=['Diffusers','SD.cpp'];
const enabled=item=>backends.includes(item?.backend);
const video=item=>item?.backend==='Diffusers' && item.imageMode==='video';
const runtimeKey=item=>video(item) ? 'ltx-diffusers':item.backend;
const script=fs.existsSync(path.join(__dirname,'ImageEngine.py')) ? path.join(__dirname,'ImageEngine.py'):
    path.resolve(__dirname,'../Resources/ImageEngine.py');
const videoRoute='/v1/videos/generations';
const routes=['/v1/images/generations','/v1/images/edits',videoRoute];
const videoMax=32*1024**2;
const responseLimit=route=>route===videoRoute ? 4*Math.ceil(videoMax/3)+65536:maxBody;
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
        if (m.backend==='Diffusers' || (m.backend==='SD.cpp' && file.toLowerCase()==='model.safetensors')) {
            const dir=m.backend==='Diffusers' ? m.path:path.win32.dirname(m.path);
            const repo=dir?.replaceAll('\\','/').match(/(?:^|\/)models--([\w.-]+?)--([^/]+)\/snapshots\/[^/]+\/?$/);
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
    QwenImage21Pipeline:'both',Flux2KleinPipeline:'both',
    LTXPipeline:'video',LTX2Pipeline:'video'
};
const candidate=file=>/^(?:model_index\.json|model\.safetensors)$/i.test(file) ||
    (/\.safetensors$/i.test(file) && !/^(?:model|diffusion_pytorch_model)(?:\.\w+)?(?:-\d+-of-\d+)?\.safetensors$/i.test(file));
const exists=async file=>(await fsp.stat(file).catch(()=>null))?.isFile();

const videoLists=['supported_resolutions','supported_sizes','supported_aspect_ratios'];
// LTX and LTX2 check a 32-pixel grid even when the VAE uses a different scale.
function videoSizes(index,transformer,vae) {
    const configs=[index,index.video_config,transformer,vae].filter(Boolean);
    const limit=(key,max)=>Math.min(max,...configs.map(c=>c[key]).filter(n=>Number.isInteger(n) && n>0));
    const width=limit('max_width',1024),height=limit('max_height',1024),pixels=limit('max_pixels',1024*576);
    const scales=vae.spatio_temporal_scaling;
    const compression=vae.spatial_compression_ratio ?? (Array.isArray(scales) && Number.isInteger(vae.patch_size)
        ? vae.patch_size*2**scales.filter(v=>v===true).length:32);
    const patch=Number.isInteger(transformer.patch_size) ? transformer.patch_size:1;
    const stride=compression*patch;
    if (!Number.isInteger(stride) || stride<1 || stride>1024) return [];
    const valid=(w,h)=>w>=256 && h>=256 && w<=width && h<=height && w*h<=pixels &&
        !(w%32 || h%32 || w%stride || h%stride);
    function pairs(items) {
        return items.slice(0,128).map(value=>{
            if (typeof value==='string' && value.length<=24) return value.split(/[xX×:]/).map(Number);
            return Array.isArray(value)?value:[value?.width,value?.height];
        }).filter(pair=>pair.length===2 && pair.every(n=>Number.isInteger(n) && n>0 && n<=1024));
    }
    function list(...keys) {
        for (const config of configs) for (const key of keys) {
            const items=config[key];
            if (Array.isArray(items) && items.length) return pairs(items);
        }
    }
    const sizes=list('supported_resolutions','supported_sizes'),ratios=list('supported_aspect_ratios');
    const presets=pairs(rules.videoSizes);
    const choices=(sizes ?? presets).filter(([w,h])=>valid(w,h) &&
        (!ratios || ratios.some(([a,b])=>w*b===h*a)));
    if (!sizes) for (const [a,b] of ratios ?? presets) {
        if (choices.some(([w,h])=>w*b===h*a)) continue;
        for (let w=width-width%32;w>=256;w-=32) {
            const h=w*b/a;
            if (Number.isInteger(h) && valid(w,h)) {choices.push([w,h]);break;}
        }
    }
    return [...new Set(choices.map(pair=>pair.join('x')))];
}

// Only complete checkpoints, never an isolated UNet, LoRA, tokenizer or LLM tensor file.
async function inspect(file,active=()=>true) {
    try {
        let size=0,name,mode,item;
        if (path.basename(file).toLowerCase()==='model_index.json') {
            const index=await json(file),dir=path.dirname(file);
            if (typeof index?._class_name!=='string' || !Object.hasOwn(modes,index._class_name) ||
                !await exists(path.join(dir,'scheduler/scheduler_config.json'))) return;
            mode=modes[index._class_name];
            const parts=new Set(['unet' in index?'unet':'transformer','vae','text_encoder']);
            if (mode==='video') {
                if (parts.has('unet')) return;
                if (index._class_name==='LTX2Pipeline')
                    for (const part of ['connectors','audio_vae','vocoder']) parts.add(part);
                for (const part of [...parts,'tokenizer','scheduler'])
                    if (!Array.isArray(index[part]) || !index[part][1]) return;
            }
            for (const [part,spec] of Object.entries(index)) {
                if (!/^\w+$/.test(part)) return;
                if (mode==='video' && videoLists.includes(part)) continue;
                if (!Array.isArray(spec) || (spec.length===2 && spec.every(v=>v===null))) continue;
                if (spec.length!==2 || typeof spec[1]!=='string') return;
                if (!['diffusers','transformers','stable_diffusion'].includes(spec[0]) ||
                    !/^[A-Za-z_]\w*$/.test(spec[1]) || !(await fsp.stat(path.join(dir,part))).isDirectory()) return;
                if (mode==='video' && ['duration_head','prompt_enhancer'].includes(part)) parts.add(part);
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
                const groups=new Map(),indexed=new Map(),shardKeys=new Map();
                for (const n of weights) {
                    const match=n.match(/^(.*)-(\d{5})-of-(\d{5})\.safetensors$/);
                    if (!match) continue;
                    const [,prefix,part,total]=match;
                    const group=groups.get(prefix) ?? {total,count:0,keys:new Set()};
                    if (group.total!==total || Number(part)<1 || part>total) return;
                    group.count++;
                    groups.set(prefix,group);
                    shardKeys.set(n,group.keys);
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
                    // Distinct volume names can point to the same cached shard.
                    const expected=indexed.get(n),seen=shardKeys.get(n);
                    if (expected || seen) for (const key of shard.names) {
                        if (seen?.has(key)) return;
                        seen?.add(key);
                        expected?.delete(key);
                    }
                    if (expected?.size) return;
                    budget-=shard.header;
                    size+=shard.size;
                }
            }
            name=path.basename(path.dirname(dir))==='snapshots' ?
                path.basename(path.dirname(path.dirname(dir))).split('--').pop():path.basename(dir);
            item=entry(backends[0],name,dir,size);
            item.imagePipeline=index._class_name;
            const main=path.join(dir,'unet' in index?'unet':'transformer','config.json');
            const needsPrecision=!nameQuant(name);
            const config=mode==='video' ? await json(main):needsPrecision ? await json(main).catch(()=>null):null;
            // Text encoders and VAEs often have a different precision from the denoiser.
            if (config && needsPrecision) {
                const {quantization,quantization_config}=config;
                item.quant=configuredQuant({quantization,quantization_config}) || undefined;
            }
            if (mode==='video') {
                item.videoSizes=videoSizes(index,config,
                    await json(path.join(dir,'vae/config.json')));
                if (!item.videoSizes.length) return;
            }
            item.imageLimit=multiImage.has(index._class_name) ? multiLimit:1;
        } else if (/\.safetensors$/i.test(file)) {
            const tensors=await tensorHeader(file);
            if (!tensors || tensors.size<100000000 ||
                ![/^model\.diffusion_model\./,/^first_stage_model\./,/^(cond_stage_model|conditioner\.embedders)\./]
                    .every(re=>tensors.names.some(key=>re.test(key)))) return;
            size=tensors.size;
            mode='strength';
            name=path.parse(file).name;
            const snapshots=path.dirname(path.dirname(file));
            if (name.toLowerCase()==='model' && path.basename(snapshots)==='snapshots')
                name=path.basename(path.dirname(snapshots)).split('--').pop();
            item=entry(backends[1],name,file,size);
            item.imageLimit=1;
        }
        if (!mode || !cleanName(name) || name.startsWith('-') || name.length>200) return;
        item.imageMode=mode;
        item.format='SAFETENSORS';
        item.capabilities=mode==='video'?['文生视频','图生视频']:
            mode==='edit'?['图像编辑']:mode==='strength'?['文生图','图生图','图像编辑']:['文生图','图像编辑'];
        return readMetadata(item);
    } catch {return undefined;}
}

// Never look for executables in a model directory. Only use configured runtimes and known installs.
async function runtime(home,env,backend,signal,{path:folder,imagePipeline:pipeline,scan}={}) {
    const checkpoint=folder && await fsp.realpath(folder).catch(()=>null);
    if (folder && !checkpoint) return;
    let excluded=false;
    const inside=file=>{
        if (!checkpoint || !file.toLowerCase().startsWith(checkpoint.toLowerCase()+path.sep)) return false;
        excluded=true;
        return true;
    };
    async function executable(file) {
        if (!local(file) || store.test(file) || inside(file) || !await exists(file)) return false;
        const real=await fsp.realpath(file).catch(()=>null);
        return local(real) && !store.test(real) && !inside(real);
    }
    // A rejected interpreter inside one model must not hide other models or leak into them.
    if (!pipeline && scan?.has(backend)) {
        const cached=scan.get(backend);
        if (!cached || await executable(cached.exe) && (!cached.engine || await executable(cached.engine))) return cached;
    }
    const result=await findRuntime(home,env,backend,signal,pipeline,executable);
    if (scan && !pipeline && !excluded) scan.set(backend,result);
    return result;
}

async function findRuntime(home,env,backend,signal,pipeline,executable) {
    const sd=backend===backends[1],ltx=backend==='ltx-diffusers';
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
    const python=ltx ? [env.GLIMMER_VIDEO_PYTHON,env.GLIMMER_IMAGE_PYTHON]:[env.GLIMMER_IMAGE_PYTHON];
    const add=dir=>{if (localPath(dir)) python.push(path.join(dir,'Scripts/python.exe'));};
    add(env.VIRTUAL_ENV);
    add(env.UV_PROJECT_ENVIRONMENT);
    if (localPath(env.CONDA_PREFIX)) python.push(path.join(env.CONDA_PREFIX,'python.exe'));
    for (const p of search) python.push(path.join(p,'python.exe'));
    const conda=new Set([path.join(home,'.conda/envs'),path.join(home,'miniconda3/envs'),path.join(home,'miniforge3/envs'),
        path.join(home,'anaconda3/envs'),...(env.CONDA_ENVS_PATH || '').split(path.delimiter)]);
    const programs=path.join(appData,'Programs/Python');
    const pipx=local(env.PIPX_HOME) ? env.PIPX_HOME:path.join(home,'.local/pipx');
    for (const p of new Set([programs,path.join(home,'.venvs'),path.join(home,'.virtualenvs'),env.WORKON_HOME,
        env.UV_TOOL_DIR || path.join(env.APPDATA || path.join(home,'AppData/Roaming'),'uv/tools'),path.join(pipx,'venvs'),...conda])) {
        if (!local(p) || p===path.parse(p).root || store.test(p)) continue;
        const matching=name=>p===programs ? /^Python3\d+$/i.test(name):
            /diffusers|image|stable.?diffusion|glimmer|comfy/i.test(name) || ltx && /video|ltx/i.test(name);
        for (const name of (await fsp.readdir(p).catch(()=>[])).filter(matching).reverse().slice(0,32)) {
            if (p===programs || conda.has(p)) python.push(path.join(p,name,'python.exe'));
            else add(path.join(p,name));
        }
    }
    add(path.join(home,'ComfyUI/.venv'));
    add(path.join(home,'Documents/ComfyUI/.venv'));
    add(path.join(home,'stable-diffusion-webui/venv'));
    python.push(path.join(home,'ComfyUI_windows_portable/python_embeded/python.exe'));
    const modules=['torch','diffusers','transformers','PIL','safetensors'];
    if (ltx) modules.push('av');
    const probe='import sys,importlib.util;sys.exit(0 if sys.version_info>=(3,9)'+(sd ? '':
        ' and all(importlib.util.find_spec(m) for m in '+JSON.stringify(modules)+')')+' else 1)';
    // Discovery does a cheap package lookup once per backend. Only a specific launch
    // resolves the real pipeline classes, before taking the current model offline.
    if (pipeline && (!Object.hasOwn(modes,pipeline) || (modes[pipeline]==='video')!==ltx)) return;
    const args=pipeline ? ['-I','-B',script,'--probe',pipeline]:['-I','-B','-c',probe];
    const deadline=Date.now()+30000;
    for (const exe of new Set(python.filter(localPath))) {
        signal?.throwIfAborted();
        if (!/^python(?:3(?:\.\d+)?)?(?:\.exe)?$/i.test(path.basename(exe)) || !await executable(exe)) continue;
        const timeout=Math.min(pipeline?20000:2500,deadline-Date.now());
        if (timeout<=0) return;
        const ok=await new Promise(resolve=>execFile(exe,args,
            {env,signal,cwd:path.dirname(script),windowsHide:true,timeout},
            (err,out)=>resolve(!err && (!pipeline || out.trimEnd().endsWith('GLIMMER_PIPELINE_OK')))));
        signal?.throwIfAborted();
        if (ok) return {exe,engine,kind:ltx ? backend:sd?'sd':'diffusers'};
    }
}

const defaultSize=imageSizeChoices.reduce((best,size)=>{
    const [w,h]=size.split('x').map(Number),[x,y]=best.split('x').map(Number);
    return w*h>x*y || w*h===x*y && w===h ? size:best;
});
function savedOptions(settings,item) {
    if (video(item)) {
        const sizes=item.videoSizes ?? rules.videoSizes;
        const size=sizes.includes(settings?.size) ? settings.size:undefined;
        const seconds=settings?.seconds;
        return videoOptions({size,seconds:Number.isInteger(seconds) && seconds>=1 && seconds<=5 ? seconds:3},sizes);
    }
    const size=imageSizeChoices.includes(settings?.size) ? settings.size:defaultSize;
    try {return options({size,steps:settings?.steps,strength:settings?.strength});}
    catch {return options({size});}
}
function videoOptions({size,seconds=3}={},sizes=rules.videoSizes) {
    if (size===undefined) size=sizes.includes('704x448')?'704x448':sizes[0];
    if (!sizes.includes(size) || !Number.isInteger(seconds) || seconds<1 || seconds>5) throw Error();
    return {size,seconds};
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
function payload(data,id,route,mode,fallbackSize,sizes) {
    const edit=route===routes[1];
    if ((mode==='video')!==(route===videoRoute)) throw Error();
    const fields=mode==='video' ? ['prompt','model','size','image','seconds','n','response_format']:
        ['prompt','model','size','image','steps','n','response_format','strength'];
    if (!routes.includes(route) || (!edit && mode==='edit') || !data || data.model!==id ||
        (data.strength!==undefined && (!edit || mode!=='strength')) ||
        Object.keys(data).some(key=>!fields.includes(key)) ||
        typeof data.prompt!=='string' || data.prompt.length>8192 || !data.prompt.trim() || data.prompt.includes('\0') || [...data.prompt].length>4096 ||
        (data.response_format!==undefined && data.response_format!=='b64_json') ||
        (data.n!==undefined && data.n!==1)) throw Error();
    if (mode==='video') {
        const result={model:id,prompt:data.prompt.trim(),...videoOptions({...fallbackSize,...data},sizes)};
        if (Object.hasOwn(data,'image')) result.image=asImage(data.image);
        return result;
    }
    if (Object.hasOwn(data,'image')!==edit) throw Error();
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
    if (video(item)) return payload({model:item.name,...settings,...input},item.name,videoRoute,item.imageMode,undefined,item.videoSizes);
    const editing=input.image || input.images!==undefined;
    const defaults={...settings};
    if (!editing || item.imageMode!=='strength') delete defaults.strength;
    return localPayload({model:item.name,...defaults,...input},item.name,routes[editing ? 1:0],item);
}
function localPayload(input,id,route,item,fallbackSize) {
    const {images,...data}=input;
    if (images===undefined) return payload(data,id,route,item.imageMode,fallbackSize,item.videoSizes);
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
function isMP4(bytes) {
    if (bytes.length>videoMax || bytes.toString('latin1',4,8)!=='ftyp') return false;
    let movie=false,media=false;
    for (let i=0;i<bytes.length;) {
        if (i+8>bytes.length) return false;
        let length=bytes.readUInt32BE(i),header=8;
        if (length===1) {
            if (i+16>bytes.length || bytes.readUInt32BE(i+8)!==0) return false;
            length=bytes.readUInt32BE(i+12);
            header=16;
        }
        if (length<header || i+length>bytes.length || i===0 && length===header) return false;
        const type=bytes.toString('latin1',i+4,i+8);
        if (type==='moov' && length>header) movie=true;
        if (type==='mdat' && length>header) media=true;
        i+=length;
    }
    return movie && media;
}
function asVideo(raw) {
    if (typeof raw!=='string' || raw.length%4 || raw.length>4*Math.ceil(videoMax/3)) throw Error();
    const bytes=Buffer.from(raw,'base64');
    if (!isMP4(bytes) || raw.length!==4*Math.ceil(bytes.length/3)) throw Error();
    // Buffer.from accepts invalid padding and skipped characters. Verify exact
    // triples in bounded chunks instead of allocating a second full video string.
    const block=3*16384;
    for (let i=0;i<bytes.length;i+=block) {
        if (!raw.startsWith(bytes.toString('base64',i,i+block),i/3*4)) throw Error();
    }
    return raw;
}
function result(raw,elapsed,route) {
    // All supported media requests ask for one result. A partial or failed job is not a completed generation.
    if (!Array.isArray(raw?.data) || raw.data.length!==1 || ReplyUsage.failed(raw)) throw Error();
    const data=raw.data[0]?.b64_json;
    const b64_json=route===videoRoute ? asVideo(data):asImage(data,true);
    const meter=new ReplyUsage();
    meter.update(raw);
    const counts=meter.result() || {calls:1,reported:0,input:0,cache:0,output:0,seconds:0,timedTokens:0};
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
        // Preserve a reported zero without inventing a cache breakdown for other engines.
        if (counts.cache || (!counts.missingInput && meter.explicitZeroCache))
            body.usage.prompt_tokens_details={cached_tokens:counts.cache};
        if (!counts.missingOutput) body.usage.completion_tokens=counts.output;
        const total=counts.input+counts.output+counts.cache+(counts.unassigned ?? 0);
        if ((!counts.missingInput && !counts.missingOutput) || counts.unassigned || meter.total===total)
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
        const clip=this.items.some(t=>t.imageID===id && t.video);
        if (!stat.isFile() || stat.size>(clip ? videoMax:10*1024**2)) throw Error();
        const bytes=await fsp.readFile(file);
        if (clip ? !isMP4(bytes):!bytes.subarray(0,8).equals(png) && !(bytes[0]===255 && bytes[1]===216)) throw Error();
        return bytes;
    }
    async append(turns,base64,signal,clip=false) {
        const imageID=randomUUID();
        const items=turns.concat({role:'assistant',content:'',imageID,...(clip && {video:true})});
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
module.exports={asVideo,asImage,script,backends,enabled,candidate,inspect,runtime,runtimeKey,routes,videoRoute,video,videoOptions,responseLimit,
    aliasTarget,editForm,maxBody,maxEditBody,payload,localPayload,chatPayload,result,options,savedOptions,History,messageLimit};
