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
    $rows=$db.Execute("SELECT TOP 2048 System.ItemPathDisplay FROM SYSTEMINDEX WHERE System.FileExtension='.gguf' OR System.FileName='manifests' OR System.FileName='manifests-v2'")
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
async function locations(home,env,active,search=indexed) {
    function configured(value) {
        if (typeof value!=='string') return;
        const file=value.trim().replace(/^"(.*)"$/,'$1')
            .replace(/^(?:~|%USERPROFILE%)(?=[\\/]|$)/i,()=>home)
            .replace(/^%(LOCALAPPDATA|APPDATA|PUBLIC|SYSTEMDRIVE)%(?=[\\/]|$)/i,(token,key)=>env[key.toUpperCase()] || token);
        if (localPath(file)) return path.normalize(file);
    }
    const roots=['.ollama/models','.lmstudio/models','.cache/lm-studio/models','.cache/huggingface/hub',
        '.cache/modelscope/hub','.cache/llama.cpp','Models','模型'].map(dir=>path.join(home,dir));
    roots.push(...[env.LLAMA_CACHE,env.LLAMA_ARG_MODELS_DIR,env.MODELSCOPE_CACHE,env.OLLAMA_MODELS,
        env.HF_HUB_CACHE,env.HUGGINGFACE_HUB_CACHE,env.TRANSFORMERS_CACHE].map(configured));
    const hf=configured(env.HF_HOME),cache=configured(env.XDG_CACHE_HOME);
    if (hf) roots.push(path.join(hf,'hub'));
    if (cache) for (const library of ['huggingface/hub','llama.cpp','modelscope/hub'])
        roots.push(path.join(cache,library));
    const roaming=configured(env.APPDATA) || path.join(home,'AppData','Roaming');
    roots.push(path.join(roaming,'LM Studio/models'),path.join(roaming,'Jan/data/models'),path.join(roaming,'Jan/data/llamacpp/models'));
    if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA,'llama.cpp'),path.join(env.LOCALAPPDATA,'nomic.ai/GPT4All'));
    // AppData usually isn't indexed. Only inspect Strata's model library, never its component cache.
    const strata=strataRoot(home,env);
    roots.push(path.join(strata,'Strata-data','models'),path.join(home,'Documents','Strata','models'));
    for (const file of [path.join(strata,'app-settings.json'),configured(env.STRATA_SETTINGS_FILE) || path.join(roaming,'Strata','settings.json')]) {
        if (!localPath(file)) continue;
        try {
            const stat=await fs.lstat(file);
            if (!stat.isFile() || stat.size>1024*1024) continue;
            const data=configured(JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,'')).data_dir);
            if (data) roots.push(path.join(data,'models'));
        } catch {} // Optional in a terminal-only installation.
    }
    const files=[];
    const target=configured(env.LLAMA_ARG_MODEL);
    if (target && /\.gguf$/i.test(target) && !cloud.test(target)) files.push(target);
    const probe=[[home,0]];
    const results=search(env.SystemRoot || env.windir);
    const ollama=env.LOCALAPPDATA && path.join(env.LOCALAPPDATA,'Ollama');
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
        env.APPDATA && path.join(env.APPDATA,'LM Studio'),ollama]) {
        if (!localPath(folder)) continue;
        try {
            const file=path.join(folder,folder===ollama?'config.json':'settings.json');
            const stat=await fs.lstat(file);
            if (!stat.isFile() || stat.size>1024*1024) continue;
            const prefs=JSON.parse((await fs.readFile(file,'utf8')).replace(/^\uFEFF/,''));
            roots.push(configured(folder===ollama ? prefs?.settings?.Models : prefs?.downloadsFolder));
        } catch {} // Optional settings. The default library remains available.
    }
    for (const file of await results) {
        if (!localPath(file) || cloud.test(file)) continue;
        if (file===path.parse(file).root) probe.push([file,1]);
        else if (/\.gguf$/i.test(file)) files.push(file);
        else if (/^manifests(?:-v2)?$/i.test(path.basename(file))) roots.push(file);
    }
    // Without Windows Search, inspect only the top of each drive and common user folders.
    for (const dir of ['Desktop','Downloads','Documents']) probe.push([path.join(home,dir),1]);
    let budget=16000;
    for (const [dir,depth] of probe) {
        if (!active() || budget<=0) break;
        try {
            for await (const child of await fs.opendir(dir)) {
                if (!active() || --budget<=0) break;
                const file=path.join(dir,child.name);
                if (cloud.test(file) || child.isSymbolicLink()) continue;
                if (child.isFile() && /\.gguf$/i.test(child.name)) files.push(file);
                if (!child.isDirectory() || /^(?:Windows|Program Files(?: \(x86\))?|ProgramData|Users|System Volume Information|Recovery|AppData|node_modules|blobs)$/i.test(child.name)) continue;
                if (/^Strata$/i.test(child.name)) {
                    roots.push(path.join(file,'Strata-data','models'),path.join(file,'models'));
                } else if (/^(?:Strata-data|\.(?:ollama|lmstudio))$/i.test(child.name)) {
                    roots.push(path.join(file,'models'));
                } else if (/^(?:manifests(?:-v2)?|ai|jan|(?:ai|llm|ollama|lm[-_ ]?studio|gguf)models?)$/i.test(child.name) ||
                    /(?:^|[-_ .])(?:llms?|models?|gguf|ollama|lm[-_ ]?studio|huggingface|modelscope|llama\.cpp|gpt4all)(?:$|[-_ .])|模型/i.test(child.name)) {
                    roots.push(file);
                } else if (depth && probe.length<160 && !child.name.startsWith('.')) probe.push([file,depth-1]);
            }
        } catch {} // A locked or unavailable directory must not stop other libraries.
    }
    const library=p=>localPath(p) && p!==path.parse(p).root && !cloud.test(p) && path.relative(home,p)!=='';
    return {roots:[...new Set(roots.filter(library))],files};
}

module.exports={locations,localPath,indexed,strataRoot};
