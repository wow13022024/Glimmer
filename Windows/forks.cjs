'use strict';

const fs=require('node:fs/promises');
const os=require('node:os');
const path=require('node:path');
const {randomBytes}=require('node:crypto');
const {isDeepStrictEqual}=require('node:util');
const {json,local,store,tensorHeader}=require('./engines.cjs');
const {key,validLimit,cleanName,reasoningLevels,defaultReasoningLevel}=require('./model-metadata.cjs');
const {nativeHeader,profileQuant,headerMetadata,mtpEnabled}=require('./strata.cjs');

// The setup scripts install packages and download weights. Only run serve.server
// in an existing installation, never a launcher found by the model scanner.
const poly='PolyStrata',maya='ProjectMaya';
const same=(a,b)=>local(a) && local(b) && path.relative(a,b)==='';
const codeRoot=dir=>local(dir) && !store.test(dir) && !/(?:^|[\\/])(?:packs|PolyStrata-data|Maya-models)(?:[\\/]|$)/i.test(dir);
async function size(file) {
    if (!local(file) || !local(await fs.realpath(file))) throw Error('non-local file');
    const stat=await fs.stat(file);
    if (!stat.isFile() || !stat.size) throw Error('missing data');
    return stat.size;
}
async function installed(file) {
    if (!codeRoot(file) || !same(file,await fs.realpath(file)) || !await size(file)) return false;
    if (process.platform!=='win32' || !/\.exe$/i.test(file)) return true;
    const fd=await fs.open(file,'r');
    try {
        const magic=Buffer.alloc(2);
        await fd.read(magic);
        return magic.toString()==='MZ';
    } finally {await fd.close();}
}
async function runtime(cwd,backend) {
    if (!codeRoot(cwd) || !same(cwd,await fs.realpath(cwd)) ||
        !await installed(path.join(cwd,'serve','server.py'))) return;
    const python=['.venv/Scripts/python.exe'];
    if (backend===poly) python.unshift('python/python.exe');
    for (const rel of python) {
        const exe=path.join(cwd,rel);
        if (await installed(exe).catch(()=>false)) return {cwd,exe,backend};
    }
}

// Derive a canonical engine command from a fixed list. The saved exe can only
// identify an installed variant, and cwd, env, lib_dirs and hooks are never imported.
async function engine(root,configured,vision=false) {
    if (!local(configured)) return;
    const rel=path.relative(root.cwd,configured).split(path.sep).join('/').toLowerCase();
    if (root.backend===poly) {
        if (vision ? !/^engine(?:-poly|-glm|-cuda12)?\/strata-vision(?:-hip)?\.exe$/.test(rel) :
            !['engine/strata.exe','engine-cuda12/strata.exe','engine-poly/strata-poly.exe',
              'engine-glm/strata-glm.exe','engine-hy4/strata-hy4.exe'].includes(rel)) return;
    } else if (vision ? rel!=='build-vision/bin/maya-vision.exe' :
        !/^build(?:-hip|-sycl|-cpu)?\/maya(?:-ds4|-mm3|-hy4|-ik2|-ling|-qwen4moe|-nemochonk)?\.exe$/.test(rel)) return;
    const exe=path.join(root.cwd,rel);
    if (await installed(exe)) return exe;
}
const files=new Set(['model','native','gguf','native-dense-gguf','ple-gguf','embd-gguf','draft-model','dflash',
    'mmproj','ple','engram','pack','glm-pack','profile','expert-profile','cal-file']);
const profiles=['cal-file','profile','expert-profile'];
const switches=new Set(['serve','no-draft','dfly2','ssd-experts','resident-experts','mmap-experts',
    'basinkv','basinkv-paged','kv-sparse','kv-whole','tail-renorm','no-tail-renorm','prefill-prefetch']);
const settings=new Set(('max-context backend kv gpu gpus threads cpu-threads prefill prefill-chunk prompt-batch kv-streaming '+
    'kv-resident expert-cache spec spec-min-p ple-io mtp-q4 mtp-hnorm mtp-max-t pool-workers rope-scaling rope-scale '+
    'basinkv-index basinkv-hot-quant basinkv-kv-quant basinkv-pool-mib batch-mtp '+
    'layer-split vram-reserve-mib resident-budget-gib conversation-cache-mib tail-skip tp parallel reserve-mib reserve-gb '+
    'drafting dspark dspark-conf suffix-draft chunk staging resident-cap kv-cache cache-gb vision-gpu main-gpu draft-floor '+
    'vram-experts ram-experts-gb vram-experts-gb session-reuse expert-vram ssd-cache ssd-policy eos').split(' '));
function options(args) {
    if (!Array.isArray(args) || args.length>256 || !args.every(x=>typeof x==='string' && x && !/[\0\r\n]/.test(x))) return;
    const flags=new Map();
    for (let i=0;i<args.length;i++) {
        if (!args[i].startsWith('--')) return;
        const flag=args[i].slice(2);
        if (flags.has(flag)) return;
        const val=args[i+1]?.startsWith('--') ? undefined:args[i+1];
        if (!val) {
            if (!switches.has(flag) && !['mtp','vision'].includes(flag)) return;
        } else {
            i++;
            if (files.has(flag)) {
                if (!local(val)) return;
            } else if (!['draft','vision','mtp'].includes(flag) || !local(val)) {
                if (!settings.has(flag) && !['draft','vision','mtp','mmap-experts'].includes(flag)) return;
                if (!/^[a-zA-Z0-9_][\w.,:+-]{0,128}$/.test(val)) return;
            }
        }
        flags.set(flag,val);
    }
    return flags;
}
async function readText(file,limit) {
    if (await size(file)>limit) throw Error('large index');
    return (await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'');
}

// Maya's DeepSeek, MiniMax and Hy4 packs reference the original weights by
// index. Check every file and tensor extent, including optional vision/draft data.
async function tensorPack(pack,kind,active) {
    const meta=await readText(path.join(pack,kind+'.txt'),1024*1024);
    const dir=meta.match(/^model_dir (.+)$/m)?.[1];
    if (!same(dir,path.dirname(pack))) return;
    if (kind!=='mm3') await size(path.join(pack,'engram.bin'));
    const index=await readText(path.join(pack,'tensors.txt'),32*1024*1024);
    const paths=[],lengths=[];
    let tensors=0;
    for (const line of index.split(/\r?\n/)) {
        if (!line) continue;
        const head=!tensors && line.match(/^file (\d+) (.+)$/);
        if (head) {
            if (!active() || paths.length>=512 || Number(head[1])!==paths.length ||
                /^(?:[\\/])|:|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(head[2])) return;
            const file=path.join(dir,head[2]);
            lengths.push(await size(file));
            paths.push(file);
        } else {
            const row=line.match(/^t \S+ \S+ (\d+) (\d+) (\d+) /);
            if (!row || !Number(row[3]) || !(Number(row[2])+Number(row[3])<=lengths[Number(row[1])])) return;
            tensors++;
        }
    }
    if (tensors) return {paths,vision:/^vision\./m.test(meta)};
}

async function check(root,cfg,plans,ggufHeader,active,target) {
    const flags=options(cfg.args),name=cfg.model_name;
    if (!flags || !cleanName(name) || name.length>256 || name.includes('|') || !local(cfg.tokenizer) ||
        cfg.backend==='metal' || (cfg.cwd && !same(cfg.cwd,root.cwd))) return;
    const maxContext=Number(flags.get('max-context'));
    const exe=await engine(root,cfg.exe);
    if (!validLimit(maxContext) || !exe) return;
    const kind=path.basename(exe,'.exe'),data=[];
    const direct=['model','native','gguf','glm-pack'].filter(k=>flags.has(k));
    const pack=flags.get('pack') || flags.get('glm-pack');
    let vision=false;
    if (['maya-ds4','maya-mm3','maya-hy4'].includes(kind)) {
        if (direct.length || !pack || !same(cfg.tokenizer,path.join(pack,'tokenizer'))) return;
        const info=await tensorPack(pack,kind.slice(5),active);
        if (!info) return;
        data.push(...info.paths);
        vision=info.vision && flags.get('vision')!=='off';
    } else {
        if (direct.length!==1 || (kind==='strata-hy4' && !flags.has('engram'))) return;
        if (flags.has('glm-pack')) {
            if (kind!=='maya' || flags.has('pack')) return;
            const source=(await readText(path.join(pack,'native_experts.txt'),1024*1024))
                .split('\n',1)[0].match(/absolute offsets in ([^,\\/:)]+\.gguf)[,)]/i)?.[1];
            if (!source) return;
            data.push(path.join(path.dirname(pack),source));
        } else data.push(flags.get(direct[0]));
    }
    const file=await fs.realpath(data[0]),primary=key(file);
    if (!local(file) || (target && !target(primary)) || !/\.(?:gguf|safetensors|strata)$/i.test(file)) return;
    if (!plans.has(primary)) plans.set(primary,null);
    if (same(root.cwd,path.dirname(file)) || same(path.dirname(exe),path.dirname(file))) return;
    for (const part of ['vocab.json','merges.txt','token_type.json']) await size(path.join(cfg.tokenizer,part));
    for (const field of profiles) {
        const src=flags.get(field);
        if (!src) continue;
        if (!/\.(?:txt|bin)$/i.test(src)) return;
        const stat=await fs.lstat(src).catch(e=>{if (e.code!=='ENOENT') throw e;});
        if (stat) {
            if (!stat.isFile() || await size(src)>64*1024*1024) return;
        } else if (field!=='cal-file' && !(root.backend===poly && path.basename(src)==='expert-profile.txt')) return;
    }
    if (pack && !same(cfg.tokenizer,path.join(pack,'tokenizer'))) return;
    if (pack && direct.length) {
        await size(path.join(pack,'index.txt'));
        if (flags.has('native-dense-gguf')) {
            if (!flags.has('ple-gguf') || !same(file,await fs.realpath(flags.get('native-dense-gguf')))) return;
            data.push(path.join(pack,'experts.bin'));
        } else {
            await size(path.join(pack,'native_experts.txt'));
            data.push(path.join(pack,'dense.bin'));
        }
    }
    if (kind==='strata' && !pack) return;
    const split=file.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
    if (split) {
        const n=Number(split[2]);
        if (split[1]!=='00001' || !n || n>512) return;
        // Maya's Qwen4 setup can replace the last n-gram shard with a separate PLE table.
        const last=kind==='maya-qwen4moe' && flags.has('ple') ? n-1:n;
        for (let i=2;i<=last;i++) data.push(file.replace(/00001(?=-of-\d{5}\.gguf$)/i,String(i).padStart(5,'0')));
    }
    for (const field of ['ple-gguf','embd-gguf','draft-model','dflash','mmproj','ple','engram','vision','draft','mtp']) {
        const part=flags.get(field);
        if (!local(part)) continue;
        if (field==='mtp' && (await fs.stat(part)).isDirectory()) {
            await size(path.join(part,'dense.txt'));
            data.push(path.join(part,'experts.bin'),path.join(part,'dense.bin'));
        } else data.push(part);
        if (field==='vision' || field==='mmproj') vision=true;
    }
    const config={exe,cwd:root.cwd,tokenizer:cfg.tokenizer,model_name:name,args:cfg.args.slice()};
    if (cfg.vision) {
        const v=cfg.vision,reader=await engine(root,v.exe,true);
        if (!reader || !local(v.mmproj) || (v.model && !local(v.model))) return;
        config.vision={exe:reader,mmproj:v.mmproj,gpu:v.gpu===true};
        data.push(v.mmproj);
        if (v.model) {
            config.vision.model=v.model;
            data.push(v.model);
        }
        vision=true;
    }
    const seen=new Set();
    // Tensor-pack indices can put an auxiliary file first. Only a direct model identifies the main weight.
    let quant=profileQuant(cfg,direct.length ? file:undefined),levels=reasoningLevels(cfg),defaultLevel;
    let total=0,budget=64*1024*1024;
    for (const part of data) {
        if (!active() || !local(part)) return;
        const real=await fs.realpath(part);
        if (!local(real)) return;
        if (seen.has(key(real))) continue;
        seen.add(key(real));
        if (!plans.has(key(real))) plans.set(key(real),null);
        const bytes=await size(real);
        if (/\.(?:gguf|dfly2)$/i.test(part)) {
            const inspect=(!quant || !levels) && direct.length && key(real)===primary;
            const header=await ggufHeader(real,inspect ? undefined:24);
            if (!header) return;
            if (inspect) {
                const metadata=headerMetadata(header,bytes,split ? Number(split[2]):1);
                quant ??= metadata.ggufQuant;
                if (!levels) {
                    levels=metadata.reasoningLevels;
                    defaultLevel=metadata.defaultReasoningLevel;
                }
            }
        } else if (/\.strata$/i.test(part)) {
            if (kind!=='strata-hy4' || !await nativeHeader(real,bytes)) return;
        } else if (/\.safetensors$/i.test(part)) {
            const header=await tensorHeader(real,budget);
            if (!header?.names.length) return;
            budget-=header.header;
        } else if (!/\.bin$/i.test(part)) return;
        total+=bytes;
    }
    if (['cuda','hip','intel','sycl','cpu'].includes(cfg.backend)) config.backend=cfg.backend;
    const gpu=Array.isArray(cfg.gpu)?cfg.gpu:[cfg.gpu];
    if (gpu.length && gpu.length<=16 && gpu.every(n=>Number.isInteger(n) && n>=0 && n<256)) config.gpu=cfg.gpu;
    for (const field of ['arch','layer_split','drafting','reasoning_effort'])
        if (typeof cfg[field]==='string' && /^[\w.,:+-]{1,80}$/.test(cfg[field])) config[field]=cfg[field];
    if (levels) defaultLevel=defaultReasoningLevel(cfg,levels) ?? defaultLevel;
    const plan={...root,file,name,config,maxContext,port:cfg.port,vision,quant,reasoningLevels:levels,defaultReasoningLevel:defaultLevel,size:total};
    if (!flags.has('no-draft')) {
        const tags=[];
        if (flags.has('dflash') && !same(file,flags.get('dflash'))) tags.push('dflash');
        if (flags.has('mtp') && (!flags.get('mtp') || mtpEnabled(flags.get('mtp')))) tags.push('mtp');
        if (tags.length) plan.detectedTags=tags;
    }
    const previous=plans.get(primary);
    if (previous===null) plans.set(primary,plan);
    else if (!isDeepStrictEqual(plan,previous)) plans.set(primary,false);
}

async function visitConfigs(backend,home,env,active,visit) {
    if (backend!==poly && backend!==maya) return false;
    const folder=backend===poly?'PolyStrata':'project-maya';
    const explicit=backend===poly?env.POLYSTRATA_HOME:env.PROJECT_MAYA_HOME;
    const bases=[home,path.join(home,'Developer'),path.join(home,'Documents','GitHub'),
        path.join(env.LOCALAPPDATA || path.join(home,'AppData','Local'),'Programs'),env.ProgramFiles,env.ProgramW6432];
    const dirs=explicit ? [explicit]:bases.filter(local).flatMap(base=>[path.join(base,folder),path.join(base,folder+'-main')]);
    let budget=128;
    for (const dir of new Set(dirs)) {
        if (!active() || !budget) return false;
        if (!codeRoot(dir)) continue;
        const cwd=backend===poly && path.basename(dir).toLowerCase()!=='terminal' ? path.join(dir,'terminal'):dir;
        const root=await runtime(cwd,backend).catch(()=>null);
        if (!root) continue;
        const entries=await fs.opendir(cwd).catch(()=>null);
        if (!entries) continue;
        const prefix=backend===poly ? /^strata-/i:/^maya-/i;
        for await (const item of entries) {
            if (!active() || !budget) return false;
            if (!item.isFile() || !prefix.test(item.name) || !/\.json$/i.test(item.name) || /\.shared-settings\.json$/i.test(item.name)) continue;
            budget--;
            const cfg=await json(path.join(cwd,item.name)).catch(()=>null);
            if (cfg && !await visit(cfg,root)) return false;
        }
    }
    return true;
}

// Read on demand for a confirmed listener only. Never add credentials to a catalog entry.
async function configuredKey(backend,port,home,env) {
    if (!Number.isInteger(port) || port<1024 || port>65535) return;
    let result;
    const complete=await visitConfigs(backend,home,env,()=>true,cfg=>{
        const {port:configured=8080,host='127.0.0.1',api_key:raw}=cfg;
        if (configured!==port && configured!==String(port)) return true;
        if (typeof host!=='string' || !['localhost','127.0.0.1','0.0.0.0','::'].includes(host.toLowerCase())) return true;
        const first=typeof raw==='string'?raw.split(',',1)[0]:
            Array.isArray(raw) && raw.every(x=>typeof x==='string')?raw[0]:undefined;
        if (!first || first.length>4096 || /[^\x20-\x7e]/.test(first)) return false;
        const value=first.trim();
        if (!value || backend===poly && value.toLowerCase()==='none' || result!==undefined && result!==value) return false;
        result=value;
        return true;
    }).catch(()=>false);
    if (complete) return result;
}

async function catalog(home,env,ggufHeader,active=()=>true,target) {
    const result=new Map();
    for (const backend of [poly,maya]) {
        const plans=new Map();
        await visitConfigs(backend,home,env,active,async (cfg,root)=>{
            await check(root,cfg,plans,ggufHeader,active,target).catch(()=>{});
            return true;
        });
        // Two engines may intentionally use the same GGUF. Keep the path key
        // for the disk scanner and both distinct plans for the model picker.
        for (const [file,plan] of plans) {
            if (!result.get(file)) result.set(file,plan || null);
            else if (plan) result.set(backend+'|'+file,plan);
        }
    }
    return result;
}

async function profile(file,home,env,ggufHeader,name,backend) {
    if (!local(file)) return;
    const id=key(await fs.realpath(file));
    const plans=await catalog(home,env,ggufHeader,undefined,k=>k===id);
    for (const plan of plans.values()) if (plan?.name===name && plan?.backend===backend) return plan;
}

async function prepare(track,plan,env) {
    const dir=track.sessionDir=await fs.mkdtemp(path.join(os.tmpdir(),'glimmer-fork-'));
    const isPoly=plan.backend===poly;
    const args=plan.config.args.slice(),ctx=Math.min(track.ctx,plan.maxContext);
    args[args.indexOf('--max-context')+1]=String(ctx);
    const resident=args.indexOf('--kv-resident');
    if (resident>=0 && Number(args[resident+1])>ctx) args[resident+1]=String(ctx);
    // Some engines rewrite their expert profile and calibration on exit.
    for (const field of profiles) {
        const i=args.indexOf('--'+field);
        if (i<0) continue;
        const src=args[i+1],dest=path.join(dir,field+path.extname(src));
        await fs.copyFile(src,dest,fs.constants.COPYFILE_EXCL).catch(e=>{
            if (e.code!=='ENOENT' || field!=='cal-file' && !(isPoly && path.basename(src)==='expert-profile.txt')) throw e;
        });
        args[i+1]=dest;
    }
    const file=path.join(dir,'model.json');
    await fs.writeFile(file,JSON.stringify({...plan.config,args,port:track.port}),{flag:'wx',mode:0o600});
    for (const name of Object.keys(env)) if (/^(?:PYTHON|MAYA_|STRATA_|POLYSTRATA_|HF_TOKEN$|HUGGING_FACE_HUB_TOKEN$)/i.test(name)) delete env[name];
    Object.assign(env,{PYTHONNOUSERSITE:'1',PYTHONUTF8:'1',HF_HUB_OFFLINE:'1',TRANSFORMERS_OFFLINE:'1'});
    track.upstreamKey=randomBytes(32).toString('hex');
    if (isPoly) Object.assign(env,{STRATA_API_KEY:track.upstreamKey,STRATA_NO_ACQUIRE:'1',
        STRATA_OWNER_ATTEST_KEY:randomBytes(32).toString('hex')});
    else Object.assign(env,{MAYA_API_KEY:track.upstreamKey,MAYA_WEB_UI:'0',MAYA_MODEL_MANAGEMENT:'0',MAYA_ENGINE_WRAP_S:'3'});
    return ['-m','serve.server','--engine',isPoly?'strata':'maya','--config',file,'--host','127.0.0.1','--port',String(track.port),
        '--idle-unload','0',...isPoly?['--offline','--owner-fd','0','--shutdown-timeout','3']:['--parent-pipe']];
}

module.exports={catalog,profile,prepare,configuredKey};
