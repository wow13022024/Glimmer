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
function indexed(root) {
    if (process.platform!=='win32' || !localPath(root)) return [];
    const exe=path.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
    return new Promise(resolve=>execFile(exe,['-NoProfile','-NonInteractive','-Command',query],
        {timeout:4000,maxBuffer:2*1024*1024,windowsHide:true},(_error,out)=>
            resolve((out || '').replace(/^\uFEFF/,'').split(/\r?\n/).filter(localPath))));
}

async function locations(home,env,active,search=indexed) {
    const roots=['.ollama/models','.lmstudio/models','.cache/lm-studio/models','.cache/huggingface/hub',
        '.cache/modelscope/hub','.cache/llama.cpp','Models','模型'].map(dir=>path.join(home,dir));
    roots.push(env.LLAMA_CACHE,env.LLAMA_ARG_MODELS_DIR,env.MODELSCOPE_CACHE,env.OLLAMA_MODELS,
        env.HF_HUB_CACHE,env.HUGGINGFACE_HUB_CACHE,env.TRANSFORMERS_CACHE);
    if (env.HF_HOME) roots.push(path.join(env.HF_HOME,'hub'));
    if (env.XDG_CACHE_HOME) for (const library of ['huggingface/hub','llama.cpp','modelscope/hub'])
        roots.push(path.join(env.XDG_CACHE_HOME,library));
    if (env.APPDATA) roots.push(path.join(env.APPDATA,'LM Studio/models'),path.join(env.APPDATA,'Jan/data/models'));
    if (env.LOCALAPPDATA) roots.push(path.join(env.LOCALAPPDATA,'llama.cpp'),path.join(env.LOCALAPPDATA,'nomic.ai/GPT4All'));
    const files=[];
    if (localPath(env.LLAMA_ARG_MODEL) && /\.gguf$/i.test(env.LLAMA_ARG_MODEL) && !cloud.test(env.LLAMA_ARG_MODEL))
        files.push(env.LLAMA_ARG_MODEL);
    const probe=[[home,0],...['Desktop','Downloads','Documents'].map(dir=>[path.join(home,dir),1])];
    const results=search(env.SystemRoot);
    const ollama=env.LOCALAPPDATA && path.join(env.LOCALAPPDATA,'Ollama');
    if (localPath(ollama)) {
        try {
            const file=path.join(ollama,'db.sqlite');
            if ((await fs.lstat(file)).isFile()) {
                const {DatabaseSync}=require('node:sqlite');
                const db=new DatabaseSync(file,{readOnly:true});
                try {
                    db.exec('PRAGMA trusted_schema=OFF');
                    roots.push(db.prepare('SELECT models FROM settings WHERE id=1').get()?.models);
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
            const prefs=JSON.parse(await fs.readFile(file,'utf8'));
            roots.push(folder===ollama ? prefs?.settings?.Models : prefs?.downloadsFolder);
        } catch {} // Optional settings. The default library remains available.
    }
    for (const file of await results) {
        if (cloud.test(file)) continue;
        if (file===path.parse(file).root) probe.push([file,1]);
        else if (/\.gguf$/i.test(file)) files.push(file);
        else if (/^manifests(?:-v2)?$/i.test(path.basename(file))) roots.push(file);
    }
    // Without Windows Search, inspect only the top of each drive and common user folders.
    let budget=16000;
    for (const [dir,depth] of probe) {
        if (!active() || budget<=0) break;
        try {
            for await (const child of await fs.opendir(dir)) {
                if (!active() || --budget<=0) break;
                const file=path.join(dir,child.name);
                if (cloud.test(file) || child.isSymbolicLink()) continue;
                if (child.isFile() && /\.gguf$/i.test(child.name)) files.push(file);
                if (!child.isDirectory() || /^(?:Windows|Program Files(?: \(x86\))?|ProgramData|Users|System Volume Information|Recovery|AppData|node_modules)$/i.test(child.name)) continue;
                if (/^(?:ollama|lm[- ]?studio|huggingface|modelscope|ai|llama\.cpp|jan|gpt4all)$|(?:^|[-_ .])(?:llms?|models?|gguf)(?:$|[-_ .])|模型/i.test(child.name)) {
                    roots.push(file);
                } else if (depth && probe.length<160 && !child.name.startsWith('.')) probe.push([file,depth-1]);
            }
        } catch {} // A locked or unavailable directory must not stop other libraries.
    }
    return {roots:[...new Set(roots.filter(p=>localPath(p) && !cloud.test(p) && path.relative(home,p)!==''))],files};
}

module.exports={locations,localPath};
