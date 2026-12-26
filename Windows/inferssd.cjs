'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomBytes}=require('node:crypto');
const {local,store,json}=require('./engines.cjs');
const {rules,GG,key}=require('./model-metadata.cjs');
const architectures=new Set(rules.inferSSDArchitectures);

function root(home,env) {
    return local(env.INFERSSD_HOME)?env.INFERSSD_HOME:
        path.join(local(env.LOCALAPPDATA)?env.LOCALAPPDATA:path.join(home,'AppData','Local'),'inferssd');
}
const models=(home,env)=>path.join(root(home,env),'models');
const safe=p=>local(p) && !store.test(p) && !/(?:^|[\\/])(?:Downloads|下载)(?:[\\/]|$)/i.test(p);

// The Windows source installer links current to a release containing a venv and
// a descriptor. Its .cmd normally supplies that descriptor to the Python CLI.
async function sourceResources(scripts) {
    const venv=path.dirname(scripts),release=path.dirname(venv);
    const descriptor=path.join(release,'engine-resources.json');
    if (path.relative(descriptor,await fs.realpath(descriptor))) return;
    const info=await json(descriptor);
    if (info.schema!=='inferssd-engine 1' || typeof info.binary!=='string' ||
        path.basename(info.binary).toLowerCase()!=='inferssd-server.exe') return;
    const files=[path.join(venv,'pyvenv.cfg'),path.join(scripts,'python.exe'),info.binary,
        ...Object.values(info.probes || {}),...Object.values(info.libraries || {})];
    if (files.length>32) return;
    for (const file of files) {
        if (typeof file!=='string') return;
        const target=path.resolve(release,file);
        if (!safe(target) || !key(target).startsWith(key(release+path.sep)) || path.relative(target,await fs.realpath(target))) return;
        const stat=await fs.stat(target);
        if (!stat.isFile() || !stat.size) return;
    }
    return descriptor;
}

async function discover(home,env) {
    // The installer puts a .cmd on PATH. Launch only the actual executable.
    const base=root(home,env);
    const paths=(env.PATH || env.Path || '').split(path.delimiter).map(p=>p.trim().replace(/^"|"$/g,''));
    const dirs=[path.join(base,'current'),base].flatMap(dir=>[
        path.join(dir,'bin'),path.join(dir,'venv','Scripts'),path.join(dir,'.venv','Scripts'),dir
    ]).concat(paths);
    const launcher=p=>safe(p) && path.basename(p).toLowerCase()==='inferssd.exe';
    for (const file of [env.INFERSSD_EXE,...dirs.filter(local).map(dir=>path.join(dir,'inferssd.exe'))]) {
        if (!launcher(file)) continue;
        try {
            const exe=await fs.realpath(file);
            if (!launcher(exe)) continue;
            const stat=await fs.stat(exe);
            if (!stat.isFile() || !stat.size) continue;
            if (process.platform==='win32') {
                const fd=await fs.open(exe,'r');
                try {
                    const header=Buffer.alloc(2);
                    await fd.read(header,0,2,0);
                    if (header.toString()!=='MZ') continue;
                } finally {await fd.close();}
            }
            const cwd=path.dirname(exe);
            if (/^scripts$/i.test(path.basename(cwd)) && /^\.?venv$/i.test(path.basename(path.dirname(cwd)))) {
                const resources=await sourceResources(cwd);
                if (!resources) continue;
                return {exe,cwd,resources};
            }
            return {exe,cwd};
        } catch {}
    }
}

async function inspect(file,installed,gguf,active=()=>true) {
    const engine=installed.InferSSD;
    if (!engine || !active() || !local(file) || !/\.gguf$/i.test(file) || gguf?.backend!==GG ||
        gguf.path!==file || !gguf.size || !architectures.has(gguf.ggufArch) ||
        /(?:^|[_. -])(?:dflash2?|dspark|draft(?:er)?|assistant|mtp|ple|embedding|reranker|adapter)(?:$|[_. -])/i.test(gguf.name)) return;
    const real=await fs.realpath(file).catch(()=>null);
    if (!local(real) || !path.relative(engine.cwd,path.dirname(real)) ||
        !path.relative(engine.cwd,await fs.realpath(path.dirname(file)).catch(()=>engine.cwd))) return;
    const {name,size,capabilities,maxContext,quant}=gguf;
    return {backend:'InferSSD',...engine,file,name,size,capabilities,maxContext,quant};
}

async function prepare(track,plan,env) {
    track.signal?.throwIfAborted();
    const session=track.sessionDir=await fs.mkdtemp(path.join(os.tmpdir(),'Glimmer-'));
    for (const key of Object.keys(env)) {
        if (/^(?:INFERSSD_|LLAMA_|GGML_|PYTHON|HF_TOKEN|HUGGING_FACE_HUB_TOKEN|LOCALAPPDATA$|PATH$)/i.test(key)) delete env[key];
    }
    // The packaged launcher locates its own engine. Keep the state and prompt cache private.
    const system=process.env.SystemRoot || 'C:\\Windows';
    env.PATH=[plan.cwd,path.join(system,'System32'),system].join(path.delimiter);
    env.LOCALAPPDATA=env.INFERSSD_HOME=session;
    if (plan.resources) {
        env.INFERSSD_RESOURCES=plan.resources;
        env.PYTHONNOUSERSITE=env.PYTHONSAFEPATH='1';
    }
    env.HF_HUB_OFFLINE=env.LLAMA_OFFLINE='1';
    env.LLAMA_API_KEY=track.upstreamKey=randomBytes(32).toString('hex');
    track.instance=path.basename(plan.file);
    if (!track.instance.includes(',')) env.LLAMA_ARG_ALIAS=track.instance;
    return ['serve','-m',plan.file,'--host','127.0.0.1','--port',String(track.port),
        '--context',String(Math.min(track.ctx,plan.maxContext || track.ctx)),'--draft-model','off'];
}

module.exports={models,discover,inspect,prepare};
