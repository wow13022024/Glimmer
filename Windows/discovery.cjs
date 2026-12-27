'use strict';

const fs=require('node:fs/promises');
const path=require('node:path');
const {execFile}=require('node:child_process');
const localPath=value=>typeof value==='string' && path.isAbsolute(value) &&
    !/^[\\/]{2}/.test(value) && !value.includes('\0');
const cloud=/(?:^|[\\/])(?:OneDrive(?: - [^\\/]+)?|iCloudDrive|Dropbox|Google Drive|\$Recycle\.Bin)(?:[\\/]|$)/i;

// Query the existing local index. Never expand an indexed file's parent into a recursive search.
const query=`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
$drives=@([IO.DriveInfo]::GetDrives() | Where-Object { $_.DriveType -in 'Fixed','Removable' -and $_.IsReady } | ForEach-Object { $_.Name })
foreach ($drive in $drives) { $drive }
$db=New-Object -ComObject ADODB.Connection
try {
    $db.CommandTimeout=2
    $db.Open("Provider=Search.CollatorDSO;Extended Properties='Application=Windows';")
    foreach ($sql in @("SELECT TOP 2048 System.ItemPathDisplay FROM SYSTEMINDEX WHERE System.FileExtension='.gguf' OR System.FileExtension='.basalt' OR System.FileExtension='.seppia' OR System.FileName='openvino_model.xml' OR System.FileName='model.safetensors' OR System.FileName='model_index.json' OR System.FileName='model.safetensors.index.json' OR System.FileName='manifests' OR System.FileName='manifests-v2'",
        "SELECT TOP 512 System.ItemPathDisplay FROM SYSTEMINDEX WHERE System.FileExtension='.safetensors' AND System.Size>=100000000")) {
        $rows=$db.Execute($sql)
        while (!$rows.EOF) {
            $file=[string]$rows.Fields.Item(0).Value
            if ($file.Length -gt 3 -and $drives -contains $file.Substring(0,3)) {
                try {
                    $attributes=[int][IO.File]::GetAttributes($file)
                    if (!($attributes -band 0x441000)) { $file }
                } catch {}
            }
            $rows.MoveNext()
        }
        $rows.Close()
    }
} catch {} finally { if ($db.State) { $db.Close() } }
`;
function runSystem(exe,args,timeout) {
    return new Promise(resolve=>execFile(exe,args,{timeout,maxBuffer:2*1024*1024,windowsHide:true},
        (_error,out)=>resolve(out || '')));
}
async function indexed(root,run=runSystem) {
    if (typeof root!=='string' || root.includes('\0') || !/^[a-z]:[\\/]/i.test(root)) return [];
    const system=path.win32.join(root,'System32');
    const exe=path.win32.join(system,'WindowsPowerShell','v1.0','powershell.exe');
    const output=await run(exe,['-NoProfile','-NonInteractive','-Command',query],4000);
    const paths=output.replace(/^\uFEFF/,'').split(/\r?\n/).filter(p=>/^[a-z]:\\/i.test(p));
    // Without PowerShell, list volume mount points read-only. Never try arbitrary drive letters.
    const drive=/^[a-z]:\\$/i;
    if (!paths.some(p=>drive.test(p))) {
        const volumes=await run(path.win32.join(system,'mountvol.exe'),[],1200);
        for (const line of volumes.split(/\r?\n/)) if (drive.test(line.trim())) paths.push(line.trim());
    }
    return paths;
}

function strataRoot(home,env) {
    return localPath(env.STRATA_DATA_DIR) ? env.STRATA_DATA_DIR :
        path.join(localPath(env.LOCALAPPDATA) ? env.LOCALAPPDATA:path.join(home,'AppData','Local'),'Strata');
}
async function locations(home,env,active,search=indexed,engines={}) {
    if (!active()) return {roots:[],files:[]};
    const folders={APPDATA:path.join(home,'AppData','Roaming'),LOCALAPPDATA:path.join(home,'AppData','Local'),
        PUBLIC:env.PUBLIC,SYSTEMDRIVE:env.SYSTEMDRIVE};
    function configured(value) {
        if (typeof value!=='string') return;
        const file=value.trim().replace(/^"(.*)"$/,'$1')
            .replace(/^(?:~|%USERPROFILE%)(?=[\\/]|$)/i,()=>home)
            .replace(/^%(LOCALAPPDATA|APPDATA|PUBLIC|SYSTEMDRIVE)%(?=[\\/]|$)/i,(token,key)=>folders[key.toUpperCase()] || token);
        if (localPath(file)) return path.normalize(file);
    }
    const roaming=folders.APPDATA=configured(env.APPDATA) || folders.APPDATA;
    const appData=folders.LOCALAPPDATA=configured(env.LOCALAPPDATA) || folders.LOCALAPPDATA;
    const library=p=>localPath(p) && p!==path.parse(p).root && !cloud.test(p) && path.relative(home,p)!=='';
    const files=new Set();
    function candidate(file) {
        if (!localPath(file) || cloud.test(file)) return;
        const name=path.basename(file);
        if (/^model_index\.json$/i.test(name) || /\.(?:safetensors|gguf|basalt|seppia)$/i.test(name) ||
            /^openvino_model\.xml$/i.test(name)) files.add(file);
        if (/^model\.safetensors(?:\.index\.json)?$/i.test(name)) files.add(path.join(path.dirname(file),'config.json'));
    }
    // Installed engines can register individual weights outside their libraries. Read only model paths.
    async function settings(file) {
        if (!active() || !library(file)) return '';
        try {
            const stat=await fs.lstat(file);
            if (stat.isFile() && stat.size<=1024*1024 && library(await fs.realpath(file)))
                return (await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'');
        } catch {} // Settings are optional.
        return '';
    }
    async function json(file,comments=false) {
        let raw=await settings(file);
        if (comments) raw=raw.replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n\r]*/g,s=>s.startsWith('//')?'':s);
        try {if (raw) return JSON.parse(raw);} catch {}
    }
    function relative(value,base) {
        const absolute=configured(value);
        if (absolute) return absolute;
        if (typeof value==='string' && value && !/^[\\/~%]|[:\0\r\n]/.test(value) && library(base))
            return path.resolve(base,value);
    }
    const roots=['.ollama/models','.lmstudio/models','.cache/lm-studio/models','.cache/huggingface/hub',
        'ComfyUI/models/checkpoints','Documents/ComfyUI/models/checkpoints','ComfyUI_windows_portable/ComfyUI/models/checkpoints',
        'stable-diffusion-webui/models/Stable-diffusion','.cache/modelscope/hub','.cache/llama.cpp','Models','模型'].map(dir=>path.join(home,dir));
    roots.push(...[env.LLAMA_CACHE,env.LLAMA_ARG_MODELS_DIR,env.MODELSCOPE_CACHE,env.OLLAMA_MODELS,
        env.HF_HUB_CACHE,env.HUGGINGFACE_HUB_CACHE,env.TRANSFORMERS_CACHE,env.GLIMMER_IMAGE_MODELS].map(configured));
    const hf=configured(env.HF_HOME),cache=configured(env.XDG_CACHE_HOME);
    if (hf) roots.push(path.join(hf,'hub'));
    if (cache) for (const library of ['huggingface/hub','llama.cpp','modelscope/hub'])
        roots.push(path.join(cache,library));
    roots.push(path.join(home,'.jan/models'),path.join(roaming,'LM Studio/models'),path.join(roaming,'Jan/data/models'),path.join(roaming,'Jan/data/llamacpp/models'));
    roots.push(path.join(appData,'llama.cpp'),path.join(appData,'nomic.ai/GPT4All'));
    for (const engine of [engines.Basalt,engines['Basalt-Ada'],engines.Seppia,engines.OpenVINO,engines['mistral.rs']])
        if (library(engine?.cwd)) roots.push(path.join(engine.cwd,'models'));
    for (const basalt of [engines.Basalt?.cwd,engines['Basalt-Ada']?.cwd].filter(library)) {
        const catalog=await json(path.join(basalt,'basalt_config.json'),true);
        if (Array.isArray(catalog?.models)) for (const entry of catalog.models.slice(0,256)) {
            const file=relative(entry?.model,basalt);
            if (file && /\.basalt$/i.test(file)) candidate(file);
        }
    }
    if (!/^\s*off\s*$/i.test(env.SEPPIA_MODELS)) {
        roots.push(configured(env.SEPPIA_MODELS),path.join(home,'.seppia/models'),path.join(home,'.cache/seppia/models'));
    }
    function seppia(target) {
        if (!library(target)) return;
        if (/\.(?:gguf|seppia)$/i.test(target)) files.add(target);
        else files.add(path.join(target,'config.json'));
    }
    seppia(configured(env.SEPPIA_MODEL || env.SEPPIA_MODEL_PATH));
    const preset=await settings(configured(env.SEPPIA_MODELS_PRESET));
    if (preset) {
        let count=0;
        for (const m of preset.matchAll(/^[ \t]*model[ \t]*=[ \t]*([^\r\n]+)/gim)) {
            if (++count>256) break;
            seppia(relative(m[1].trim(),engines.Seppia?.cwd));
        }
    }
    const ov=configured(env.OVMS_MODEL_REPOSITORY_PATH);
    if (library(ov)) {
        roots.push(ov);
        const catalog=await json(path.join(ov,'config.json'));
        for (const rows of [catalog?.mediapipe_config_list,catalog?.model_config_list]) {
            if (!Array.isArray(rows)) continue;
            for (const row of rows.slice(0,256)) {
                const dir=relative(row?.base_path ?? row?.config?.base_path,ov);
                if (library(dir)) candidate(path.join(dir,'openvino_model.xml'));
            }
        }
    }
    // AppData usually isn't indexed. Only inspect Strata's model library, never its component cache.
    const strata=strataRoot(home,env);
    roots.push(path.join(strata,'Strata-data','models'),path.join(home,'Documents','Strata','models'));
    for (const file of [path.join(strata,'app-settings.json'),configured(env.STRATA_SETTINGS_FILE) || path.join(roaming,'Strata','settings.json')]) {
        const data=configured((await json(file))?.data_dir);
        if (data) roots.push(path.join(data,'models'));
    }
    const target=configured(env.LLAMA_ARG_MODEL);
    if (target && /\.gguf$/i.test(target)) candidate(target);
    if (!active()) return {roots:[],files:[]};
    const probe=[[home,0]];
    const results=search(env.SystemRoot || env.windir);
    const ollama=path.join(appData,'Ollama');
    if (localPath(ollama)) {
        try {
            const file=path.join(ollama,'db.sqlite');
            if ((await fs.lstat(file)).isFile()) {
                const {DatabaseSync}=require('node:sqlite');
                const db=new DatabaseSync(file,{readOnly:true});
                try {
                    db.exec('PRAGMA trusted_schema=OFF');
                    roots.push(configured(db.prepare('SELECT models FROM settings WHERE id=1').get()?.models));
                } finally {db.close();}
            }
        } catch {} // Older versions use config.json instead.
    }
    for (const folder of [path.join(home,'.lmstudio'),path.join(home,'.cache/lm-studio'),
        path.join(roaming,'LM Studio'),ollama]) {
        if (!localPath(folder)) continue;
        const prefs=await json(path.join(folder,folder===ollama?'config.json':'settings.json'));
        roots.push(configured(folder===ollama ? prefs?.settings?.Models : prefs?.downloadsFolder));
    }
    for (const file of await results) {
        if (!localPath(file) || cloud.test(file)) continue;
        if (file===path.parse(file).root) probe.push([file,1]);
        else if (/^manifests(?:-v2)?$/i.test(path.basename(file))) roots.push(file);
        else candidate(file);
    }
    // Without Windows Search, inspect only the top of each drive and common user folders.
    for (const dir of ['Desktop','Downloads','Documents']) probe.push([path.join(home,dir),1]);
    let budget=16000;
    const opened=new Set();
    for (const [dir,depth] of probe) {
        if (!active() || budget<=0) break;
        const identity=process.platform==='win32' ? dir.toLowerCase():dir;
        if (opened.has(identity)) continue;
        opened.add(identity);
        try {
            for await (const child of await fs.opendir(dir)) {
                if (!active() || --budget<=0) break;
                const file=path.join(dir,child.name);
                if (cloud.test(file) || child.isSymbolicLink()) continue;
                if (child.isFile()) candidate(file);
                if (!child.isDirectory() || /^(?:Windows|Program Files(?: \(x86\))?|ProgramData|Users|System Volume Information|Recovery|AppData|node_modules|blobs)$/i.test(child.name)) continue;
                if (/^Strata$/i.test(child.name)) {
                    roots.push(path.join(file,'Strata-data','models'),path.join(file,'models'));
                } else if (/^(?:Strata-data|\.(?:ollama|lmstudio)|basalt|seppia|ovms|OpenVINO Model Server)$/i.test(child.name)) {
                    roots.push(path.join(file,'models'));
                } else if (/^(?:manifests(?:-v2)?|ai|jan|(?:ai|llm|ollama|lm[-_ ]?studio|gguf)models?)$/i.test(child.name) ||
                    /(?:^|[-_ .])(?:llms?|models?|gguf|ollama|lm[-_ ]?studio|huggingface|modelscope|llama\.cpp|gpt4all)(?:$|[-_ .])|模型/i.test(child.name)) {
                    roots.push(file);
                } else if (depth && probe.length<160 && !child.name.startsWith('.')) probe.push([file,depth-1]);
            }
        } catch {} // A locked or unavailable directory must not stop other libraries.
    }
    return {roots:[...new Set(roots.filter(library))],files:[...files]};
}

module.exports={locations,localPath,indexed,strataRoot};
