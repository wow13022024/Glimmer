'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {isDeepStrictEqual}=require('node:util');
const {randomBytes}=require('node:crypto');
const {localPath,strataRoot}=require('./discovery.cjs');
const {nameQuant,exactQuant,reasoningLevels,defaultReasoningLevel}=require('./model-metadata.cjs');

// A prepared trunk is only part of an installation. Never launch a program or
// shortcut from a model folder. Resolve the official Control runtime afresh.
const prepared=/[\\/]prepared[\\/][^\\/]+[\\/]trunk\d+\.gguf$/i;

// Read only model-level precision fields. KV, vision, PLE and draft data can use unrelated formats.
function profileQuant(cfg,file) {
    const tier=/(?:^|-)(sq-\d+|compact|balanced|ultra)$/i;
    function exact(value) {
        if (typeof value!=='string' || value.length>40) return;
        const label=value.trim();
        return /^(?:sq-\d+|compact|balanced|ultra)$/i.test(label) ? label.toUpperCase():exactQuant(label);
    }
    for (const value of [cfg.installer?.quant,cfg.quantization_level,cfg.quant,cfg.quantization?.name,cfg.quantization]) {
        const label=exact(value);
        if (label) return label;
    }
    return cfg.model_name.match(tier)?.[1].toUpperCase() || nameQuant(cfg.model_name) ||
        (file ? nameQuant(file) || (prepared.test(file) ? exact(path.basename(path.dirname(file))):undefined):undefined);
}

// gguf.cjs uses the prepared-file filter above. Resolve the reader only after both modules load.
function headerMetadata(header,size,volumes) {
    // The launch profile already determines modalities. Do not derive them from a tokenizer template.
    const model={name:'',capabilities:['文本']};
    return require('./gguf.cjs').readGGUF(header,size,model,0,volumes) ? model:{};
}
// Only use validated MTP inputs. Speculative settings and draft paths alone do not identify a method.
function mtpEnabled(value) {
    return local(value) || /^\d+$/.test(value) && Number(value)>0 || /^(?:on|true)$/i.test(value);
}
const same=(a,b)=>localPath(a) && localPath(b) && path.relative(a,b)==='';
async function exists(file,dir=false) {
    if (!localPath(file)) return false;
    const stat=await fs.stat(file).catch(()=>null);
    return dir ? stat?.isDirectory():stat?.isFile() && stat.size>0;
}
const key=file=>process.platform==='win32' ? file.toLowerCase():file;
const local=file=>localPath(file) && !/(?:^|[\\/])(?:OneDrive(?: - [^\\/]+)?|iCloudDrive|Dropbox|Google Drive|\$Recycle\.Bin)(?:[\\/]|$)/i.test(file);
const shapes=new Map([['engine',''],['q4-lite','q4_lite'],['hy4','hy4'],['inkling','inkling2'],['ling32','ling32'],['nemochonk','nemochonk']]);
const contextFlags=['--max-context','--max-ctx','--context','--ctx'];
async function json(file) {
    if (!local(file)) return;
    const stat=await fs.lstat(file).catch(()=>null);
    if (!stat?.isFile() || stat.size>1024*1024) return;
    try {return JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));} catch {}
}
async function inside(dir,file) {
    const rel=path.relative(await fs.realpath(dir),await fs.realpath(file));
    return !path.isAbsolute(rel) && !rel.startsWith('..');
}
const release=/^\d+(?:\.\d+)+(?:[-+][a-z\d._-]+)?$/i;
async function runtime(root,store,preferred,explicit) {
    const controls=path.join(store,'control');
    const pointer=await json(path.join(controls,'active.json'));
    const versions=[pointer?.folder];
    if (local(preferred) && same(path.dirname(preferred),controls)) versions.push(path.basename(preferred));
    const dirs=versions.filter(v=>typeof v==='string' && /^\d[\w.+-]*$/.test(v)).map(v=>path.join(controls,v));
    if (local(explicit)) dirs.unshift(explicit);
    const terminal=path.join(root,'terminal'),current=path.join(terminal,'current');
    dirs.push(current,path.join(root,'control'));
    async function valid(dir) {
        if (!local(dir) || /(?:^|[\\/])(?:models|prepared|packs)(?:[\\/]|$)/i.test(dir)) return;
        const exe=path.join(dir,'python','python.exe'),server=path.join(dir,'serve','server.py');
        if (await exists(exe) && await exists(server) && await inside(path.dirname(dir),dir) &&
            await inside(dir,exe) && await inside(dir,server)) return {cwd:dir,exe};
    }
    for (const dir of new Set(dirs)) {
        const found=await valid(dir);
        if (found) return found;
    }
    // Strata Terminal writes current.txt when the volume doesn't support junctions.
    const marker=path.join(current,'current.txt'),stat=await fs.lstat(marker).catch(()=>null);
    if (stat?.isFile() && stat.size<=4096) {
        const value=(await fs.readFile(marker,'utf8').catch(()=>'')).trim();
        if (local(value) && same(path.dirname(value),terminal) && release.test(path.basename(value))) {
            const found=await valid(value);
            if (found) return found;
        }
    }
    // A stale active.json must not hide an otherwise complete Control installation.
    const installed=await fs.readdir(controls,{withFileTypes:true}).catch(()=>[]);
    const versionsByAge=installed.filter(d=>d.isDirectory() && release.test(d.name))
        .sort((a,b)=>b.name.localeCompare(a.name,'en',{numeric:true}));
    for (const entry of versionsByAge.slice(0,64)) {
        const found=await valid(path.join(controls,entry.name));
        if (found) return found;
    }
}

// Control itself validates signatures and GPU compatibility before executing.
async function engineInstalled(store,component) {
    const shape=shapes.get(component.slice('strata-'.length));
    const dir=path.join(shape ? path.join(store,'shapes',shape):store,'engine');
    const entries=await fs.opendir(dir).catch(()=>null);
    if (!entries) return false;
    let budget=64;
    for await (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        if (--budget<0) break;
        const folder=path.join(dir,entry.name);
        const meta=await json(path.join(folder,'engine-component.json'));
        if (meta?.id!==component || !/^strata(?:-[\w-]+)?\.exe$/i.test(meta.entrypoint)) continue;
        const exe=path.join(folder,meta.entrypoint);
        if (await exists(exe) && await inside(store,exe)) return true;
    }
    return false;
}

// Native .strata v1 files use one of two six-section layouts. Read only the table.
async function nativeHeader(file,size) {
    const fd=await fs.open(file,'r');
    try {
        const b=Buffer.alloc(416);
        if ((await fd.read(b)).bytesRead!==b.length || b.toString('latin1',0,8)!=='STRATA\x00\x01') return false;
        function layout(base,page) {
            const ranges=[];
            for (let i=0;i<6;i++) {
                const offset=base+64*i;
                if (b.readUInt32LE(offset+48)!==i) return false;
                const start=Number(b.readBigUInt64LE(offset)),length=Number(b.readBigUInt64LE(offset+8));
                if (!length && i) continue;
                if (!length || start<4096 || start%page || start+length>size ||
                    ranges.some(([a,z])=>start<z && a<start+length)) return false;
                ranges.push([start,start+length]);
            }
            return true;
        }
        return layout(16,4096)!==layout(32,16384);
    } finally {await fd.close();}
}

async function installDirs(home,env,root,store) {
    if (env.STRATA_INSTALL_DIR) return [env.STRATA_INSTALL_DIR];
    const app=path.dirname(store);
    const dirs=new Set([path.join(root,'install'),path.join(app,'install')]);
    const cli=env.STRATA_SETTINGS_FILE || path.join(env.APPDATA || path.join(home,'AppData','Roaming'),'Strata','settings.json');
    for (const file of new Set([cli,path.join(app,'app-settings.json'),path.join(root,'app-settings.json')])) {
        const saved=await json(file);
        if (Array.isArray(saved?.installs)) for (const dir of saved.installs.slice(0,20)) if (local(dir)) dirs.add(dir);
        if (local(saved?.data_dir)) dirs.add(path.join(saved.data_dir,'install'));
    }
    return dirs;
}
async function check(cfg,root,store,ggufHeader,plans,engines,target,explicit) {
    const name=cfg?.model_name;
    if (!Array.isArray(cfg?.args) || cfg.args.length>512 ||
        !cfg.args.every(a=>typeof a==='string' && !/[\0\n\r]/.test(a))) return;
    const args=cfg.args.flatMap(v=>/^--[\w-]+=/.test(v) ? [v.slice(0,v.indexOf('=')),v.slice(v.indexOf('=')+1)]:[v]);
    const arg=flag=>{
        const i=args.indexOf(flag);
        return i<0 || args[i+1]?.startsWith('--') ? undefined:args[i+1];
    };
    const file=arg('--native') || arg('--model') || arg('--gguf');
    if (!local(file) || !/\.(gguf|strata)$/i.test(file)) return;
    const real=await fs.realpath(file);
    if (!local(real)) return;
    const primary=key(real);
    if (target && !target(primary)) return;
    if (!plans.has(primary)) plans.set(primary,null);
    const weights=new Set([file]);
    for (const flag of ['--native-dense-gguf','--ple-gguf','--embd-gguf','--engram','--dmtp5','--vision','--vision-shard']) {
        const part=arg(flag);
        if (flag!=='--vision' && args.includes(flag) && !part) return;
        if (!part) continue;
        if (!local(part)) return;
        weights.add(part);
    }
    // Only the first GGUF shard is named by some Flash-Next configs.
    const split=file.match(/-(\d{5})-of-(\d{5})\.gguf$/i);
    if (split) {
        const count=Number(split[2]);
        if (split[1]!=='00001' || !count || count>512) return;
        for (let i=2;i<=count;i++) weights.add(file.replace(/-00001-of-(?=\d{5}\.gguf$)/i,'-'+String(i).padStart(5,'0')+'-of-'));
    }
    const paths=new Set();
    for (const weight of weights) {
        const dest=await fs.realpath(weight);
        if (!local(dest)) return;
        paths.add(dest);
        if (!plans.has(key(dest))) plans.set(key(dest),null);
    }
    const component=typeof cfg.exe==='string' && cfg.exe.match(/^component:strata-([\w-]+)$/)?.[1];
    if (!shapes.has(component) || cfg.backend==='metal' || typeof name!=='string' || !/^[\w][\w./:+-]{0,255}$/.test(name) ||
        args.some(a=>/^--(?:host|port|api-key|log|env|remote|plugin|exec|cmd|config|expert-profile-save)(?:-|$)/i.test(a) ||
            /^--/.test(a) && args.indexOf(a)!==args.lastIndexOf(a))) return;
    if (['--native','--model','--gguf'].filter(flag=>args.includes(flag)).length!==1 ||
        contextFlags.filter(flag=>args.includes(flag)).length!==1) return;
    const contextFlag=contextFlags.find(flag=>args.includes(flag));
    const maxContext=Number(arg(contextFlag));
    if (!Number.isSafeInteger(maxContext) || maxContext<1 || maxContext>0x7fffffff) return;
    const dense=arg('--native-dense-gguf'), ple=arg('--ple-gguf'), pack=arg('--pack');
    if (dense && !same(file,dense)) return;
    if (prepared.test(real) || cfg.arch==='qwen4exp_q4_lite' || cfg.exe==='component:strata-q4-lite') {
        // Native Qwen4 tiers carry their own experts. Only GGUF trunks need a separate pack.
        if (!ple || !/\.gguf$/i.test(ple) || same(real,await fs.realpath(ple))) return;
        if (/\.gguf$/i.test(file) && (!dense || !pack || !arg('--expert-profile'))) return;
    }
    if (cfg.exe==='component:strata-hy4' && /\.strata$/i.test(file) && !arg('--engram')) return;
    if (args.includes('--pack') && (!local(pack) || !(await exists(path.join(pack,'native_experts.txt')) ||
        await exists(path.join(pack,'experts.bin')) || await exists(path.join(pack,'index.txt'))))) return;
    const control=await runtime(root,store,cfg.cwd,explicit);
    if (!control) return;
    if (args.includes('--expert-profile')) {
        const profile=arg('--expert-profile');
        if (!local(profile)) return;
        if (!await exists(profile)) {
            // Only replace a missing bundled Control/data profile, never a user-supplied file.
            const data=path.dirname(profile),previous=path.dirname(data),name=path.basename(profile);
            if (await fs.lstat(profile).catch(()=>null) || path.basename(data)!=='data' ||
                !/^expert-profile(?:-coder|-sycl)?\.bin$/.test(name) ||
                !(same(previous,cfg.cwd) || same(path.dirname(previous),path.join(store,'control')) ||
                    same(path.dirname(previous),path.join(root,'terminal'))) ||
                !(path.basename(previous)==='control' || release.test(path.basename(previous)) &&
                    ['control','terminal'].includes(path.basename(path.dirname(previous))))) return;
            const replacement=path.join(control.cwd,'data',name);
            if (!await exists(replacement) || !await inside(control.cwd,replacement)) return;
            args[args.indexOf('--expert-profile')+1]=replacement;
        }
    }
    const mtp=arg('--mtp');
    if (mtp && !/^\d+$/.test(mtp) && (!local(mtp) || !await exists(mtp) &&
        !await exists(path.join(mtp,'experts.bin')) && !await exists(path.join(mtp,'experts.txt')))) return;
    if (!local(cfg.tokenizer)) return;
    for (const token of ['vocab.json','merges.txt','token_type.json'])
        if (!await exists(path.join(cfg.tokenizer,token))) return;
    let size=0,quant=profileQuant(cfg,real),levels=reasoningLevels(cfg),defaultLevel;
    for (const weight of paths) {
        const stat=await fs.stat(weight);
        if (!stat.isFile() || !stat.size) return;
        if (/\.gguf$/i.test(weight)) {
            const inspect=(!quant || !levels) && key(weight)===primary;
            const header=await ggufHeader(weight,inspect ? undefined:24);
            if (!header) return;
            if (inspect) {
                const metadata=headerMetadata(header,stat.size,split ? Number(split[2]):1);
                quant ??= metadata.ggufQuant;
                if (!levels) {
                    levels=metadata.reasoningLevels;
                    defaultLevel=metadata.defaultReasoningLevel;
                }
            }
        } else if (!/\.strata$/i.test(weight) || !await nativeHeader(weight,stat.size)) return;
        size+=stat.size;
    }
    if (!engines.has(component)) engines.set(component,await engineInstalled(store,'strata-'+component));
    if (!engines.get(component)) return;
    // Only data fields go to the private config. No hooks, custom programs, logs or secrets.
    const config={exe:cfg.exe,model_name:name,arch:cfg.arch,tokenizer:cfg.tokenizer,cwd:control.cwd,args};
    for (const k of ['gpu','layer_split','backend','drafting','reasoning_effort','sampling','cuda'])
        if (cfg[k]!==undefined) config[k]=cfg[k];
    const vision=cfg.vision;
    if (vision && local(vision.exe) && /^strata-vision(?:-hip)?\.exe$/i.test(path.basename(vision.exe)) &&
        local(vision.mmproj) && same(file,vision.model) && await exists(vision.exe) && await inside(store,vision.exe)) {
        // Keep the text engine usable when a separate visual projector has gone missing or is incomplete.
        const mm=await fs.realpath(vision.mmproj).catch(()=>null);
        if (local(mm) && !same(real,mm) && await ggufHeader(mm,24).catch(()=>null)) {
            if (!plans.has(key(mm))) plans.set(key(mm),null);
            config.vision={exe:vision.exe,mmproj:mm,model:file,elastic:true};
        }
    }
    if (!config.vision && !arg('--vision')) config.args=args.filter(v=>v!=='--vision');
    if (levels) defaultLevel=defaultReasoningLevel(cfg,levels) ?? defaultLevel;
    const plan={...control,store,config,file,name,size,quant,reasoningLevels:levels,defaultReasoningLevel:defaultLevel,contextFlag,maxContext,port:cfg.port,
        vision:!!(config.vision || arg('--vision') || arg('--vision-shard'))};
    if (args.includes('--mtp') && (!mtp || mtpEnabled(mtp)) && !args.includes('--no-draft') &&
        Number(arg('--draft-tokens'))!==0) plan.detectedTags=['mtp'];
    const previous=plans.get(primary);
    if (previous===null) plans.set(primary,plan);
    else if (!isDeepStrictEqual(previous,plan)) plans.set(primary,false);
}

async function catalog(home,env,ggufHeader,active=()=>true,target) {
    const root=strataRoot(home,env);
    // STRATA_DATA_DIR relocates the installer and its profiles. Control resolves
    // components separately, under LocalAppData unless explicitly overridden.
    const store=local(env.STRATA_COMPONENTS_DIR) ? env.STRATA_COMPONENTS_DIR :
        path.join(strataRoot(home,{LOCALAPPDATA:env.LOCALAPPDATA}),'components');
    const plans=new Map(),engines=new Map(),visited=new Set();
    let budget=256;
    for (const dir of await installDirs(home,env,root,store)) {
        if (!active() || budget<=0) break;
        if (!local(dir)) continue;
        const real=await fs.realpath(dir).catch(()=>null);
        if (!local(real) || path.parse(real).root===real || visited.has(key(real))) continue;
        visited.add(key(real));
        const files=await fs.opendir(dir).catch(()=>null);
        if (!files) continue;
        for await (const entry of files) {
            if (!active() || budget<=0) break;
            if (!entry.isFile() || !/^strata-.+\.json$/i.test(entry.name) || /\.shared-settings\.json$/i.test(entry.name)) continue;
            budget--;
            const cfg=await json(path.join(dir,entry.name));
            await check(cfg,root,store,ggufHeader,plans,engines,target,env.STRATA_CONTROL_DIR).catch(()=>{});
        }
    }
    for (const [k,v] of plans) if (v===false) plans.set(k,null);
    return plans;
}

async function profile(file,home,env,ggufHeader,name) {
    if (!local(file)) return;
    const target=key(await fs.realpath(file));
    const plan=(await catalog(home,env,ggufHeader,undefined,value=>value===target)).get(target);
    if (plan && (!name || plan.name===name)) return plan;
}

async function prepare(track,plan,env) {
    const {config}=plan;
    const ctx=Math.min(track.ctx,plan.maxContext);
    const args=config.args;
    args[args.indexOf(plan.contextFlag)+1]=String(ctx);
    const resident=args.indexOf('--kv-resident');
    if (resident>=0 && Number(args[resident+1])>ctx) args[resident+1]=String(ctx);
    const dir=track.sessionDir=await fs.mkdtemp(path.join(os.tmpdir(),'glimmer-strata-'));
    const file=path.join(dir,'model.json');
    await fs.writeFile(file,JSON.stringify({...config,port:track.port}),{flag:'wx',mode:0o600});
    for (const key of Object.keys(env)) if (/^PYTHON(?:PATH|HOME)$|^STRATA_(?:API_KEY|TELEMETRY_KEY|COMPONENTS_DIR|CONTROL_DIR)$/i.test(key)) delete env[key];
    track.upstreamKey=randomBytes(32).toString('hex');
    Object.assign(env,{STRATA_NO_ACQUIRE:'1',STRATA_OWNER_ATTEST_KEY:randomBytes(32).toString('hex'),
        STRATA_COMPONENTS_DIR:plan.store,STRATA_CONTROL_DIR:plan.cwd,
        STRATA_API_KEY:track.upstreamKey,PYTHONNOUSERSITE:'1',PYTHONUTF8:'1'});
    return ['-m','serve.server','--engine','strata','--config',file,'--host','127.0.0.1','--port',String(track.port),
        '--offline','--owner-fd','0','--shutdown-timeout','3'];
}

module.exports={prepared,profile,prepare,catalog,nativeHeader,profileQuant,headerMetadata,mtpEnabled};
