'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {execFile}=require('node:child_process');
const {isDeepStrictEqual}=require('node:util');

function valid(port) {return Number.isInteger(port) && port>=1024 && port<=65535;}
function localPort(value) {
    const match=typeof value==='string' && value.match(/^(?:http:\/\/)?(?:localhost|127\.0\.0\.1|0\.0\.0\.0):(\d{1,5})(?:\/(?:v1|api))?\/?$/i);
    if (match && valid(+match[1])) return +match[1];
}

// The same name allowlist runs in PowerShell and in the native tasklist fallback.
// Only a process attached to a loopback/wildcard listener can become a candidate.
const native=[
    ['ollama',/^ollama(?: app)?$/i],
    ['studio',/^(?:llmster|LM Studio(?: Helper)?)$/i],
    ['llamafile',/^llamafile$/i],
    ['mistralrs',/^mistralrs(?:-server)?$/i],
    ['ovms',/^ovms$/i],
    ['seppia',/^seppia$/i],
    ['basalt',/^basalt$/i],
    ['inferssd',/^inferssd-server$/i],
    ['llama.cpp',/^(?:llama-server(?:[-_](?:avx[0-9]*|cuda[0-9]*|vulkan|cpu))?|llama_cpp\.server)$/i],
    ['koboldcpp',/^koboldcpp(?:[-_](?:nocuda|cuda|rocm|vulkan|cpu|windows|avx[0-9]*|[0-9.]+))*$/i],
    ['vllm',/^vllm$/i],
    ['sglang',/^sglang$/i]
];
// Match the interpreter's entry point, never a module name embedded in a prompt,
// arbitrary script argument, environment or a Python -c string.
// Quoted options are accepted only as complete arguments.
const word=name=>'(?:"'+name+'"|'+name+')';
const moduleArg=name=>word('-m')+'\\s+'+word(name);
const scriptArg=name=>'(?:"(?!-)(?:[^"]*[\\\\/])?'+name+'"|(?:(?!-)[^\\s"]*[\\\\/])?'+name+')';
const serveCLI=(cli,entry)=>'(?:'+moduleArg(entry)+'|'+scriptArg(cli+'\\.exe')+')\\s+'+word('serve');
const server='(?:'+moduleArg('serve\\.server')+'|'+scriptArg('serve[\\\\/]server\\.py')+')';
const selected=name=>'\\s+(?:"--engine='+name+'"|'+word('--engine')+'(?:\\s+|=)'+word(name)+')';
const polyRoot='PolyStrata(?:-main)?[\\\\/](?:terminal[\\\\/])?';
const polyRules=file=>[
    ['polystrata',file('serve[\\\\/]server\\.py')+selected('strata')],
    ['polystrata',server+selected('strata'),file('(?:\\.venv[\\\\/]Scripts|python)[\\\\/]python\\.exe')],
    ['polystrata',server+selected('strata')+'\\s+'+word('--config')+'(?:\\s+|=)'+file('strata-[\\w.-]+\\.json')]
];
const basaltServer=moduleArg('serve\\.server')+'\\s+'+word('--engine-bin')+'(?:\\s+|=)';
const ada='\\.?basalt(?:-v?\\d+(?:\\.\\d+)*)?[-_ ]ada(?:[-_. ][\\w.-]+)?[\\\\/]bin[\\\\/]basalt\\.exe';
const pythonPattern=(pattern,interpreter=/(?:"[^"]+"|[^\s"]+)/.source)=>
    '^'+interpreter+/\s+(?:(?:-[uEsBIOSqP]+|-X\s*utf8(?:=[01])?)\s+)*/.source+'(?:'+pattern+')'+/(?:\s|$)/.source;
const python=[
    ['vllm',moduleArg('vllm\\.entrypoints\\.openai\\.api_server')],
    ['vllm',serveCLI('vllm','vllm(?:\\.entrypoints\\.cli\\.main)?')],
    ['sglang',moduleArg('sglang\\.(?:launch_server|srt\\.entrypoints\\.http_server)')],
    ['sglang',serveCLI('sglang','sglang(?:\\.cli\\.main)?')],
    ['llama.cpp',moduleArg('llama_cpp\\.server')],
    // Basalt and Strata both use serve.server. Require the engine-specific first argument.
    ['basalt-ada',basaltServer+'(?:"[a-z]:[\\\\/](?:[^"]*[\\\\/])?'+ada+'"|[a-z]:[\\\\/](?:[^\\s"]*[\\\\/])?'+ada+')'],
    ['basalt',basaltServer+
        '(?:"[a-z]:[\\\\/][^"]*[\\\\/]basalt\\.exe"|[a-z]:[\\\\/][^\\s"]*[\\\\/]basalt\\.exe)'],
    // PolyStrata still selects "strata". Require its launcher, interpreter or immediate config path.
    ...polyRules(file=>scriptArg(polyRoot+file)),
    ['projectmaya',server+selected('maya')],
    ['projectmaya',scriptArg('project-maya(?:-main)?[\\\\/]serve[\\\\/]server\\.py')+selected('strata')],
    ['strata',server+selected('strata')],
    ['strata',scriptArg('strata\\.py')+'\\s+'+word('serve')],
    ['koboldcpp',moduleArg('koboldcpp')+'|'+scriptArg('koboldcpp\\.py')]
].map(([engine,pattern,interpreter])=>[engine,new RegExp(pythonPattern(pattern,interpreter),'i')]);

// Resolve renamed checkouts in the child without returning command lines or user paths.
const control=/(?<control>"[a-z]:[\\/][^":*?<>|\r\n]+[\\/]terminal|[a-z]:[\\/][^\s":*?<>|]+[\\/]terminal)[\\/]/.source;
const renamed=polyRules(file=>control+file+'"?').map(([,pattern,interpreter])=>
    "$cmd -match '"+pythonPattern(pattern,interpreter)+"'").join(' -or ');

function classify(rules,variable) {
    return rules.map(([engine,regex],i)=>(i?'elseif':'if')+
        " ("+variable+" -match '"+regex.source+"') { $engine='"+engine+"' }").join(' ');
}
const identifyEngine=[
    '  $engine=$null',
    '  '+classify(native,'$name'),
    "  if ($name -match '^pythonw?(?:[0-9.]+)?$') {",
    // Query only the listening Python PID. No command line leaves this child.
    '    $cmd=(Get-CimInstance Win32_Process -Filter "ProcessId=$owner" -Property CommandLine -ErrorAction SilentlyContinue).CommandLine',
    '    '+classify(python,'$cmd'),
    "    if ($engine -eq 'strata' -and ("+renamed+")) {",
    '      $control=$Matches.control.TrimStart(\'"\').Replace("/","\\")',
    '      $repo=[IO.Path]::GetDirectoryName($control)',
    '      $homeDir="$env:POLYSTRATA_HOME".Replace("/","\\").TrimEnd("\\")',
    '      if ($control -eq $homeDir -or $repo -eq $homeDir -or',
    '          ([IO.DriveInfo]::new($control.Substring(0,3)).DriveType -in "Fixed","Removable" -and [IO.File]::Exists("$repo\\polystrata.py"))) { $engine="polystrata" }',
    '    }',
    '  }'
].join('\n');
const script=[
    "$ErrorActionPreference='Stop'",
    "$sockets=Get-NetTCPConnection -State Listen | Where-Object { ($_.LocalAddress -in '127.0.0.1','0.0.0.0','::') -and $_.LocalPort -ge 1024 }",
    // An unknown or same-engine process on a wildcard address can share a port.
    // Check ownership before filtering names, not after identifying the engine.
    '$unique=foreach ($portGroup in ($sockets | Group-Object LocalPort)) {',
    '  if (@($portGroup.Group.OwningProcess | Sort-Object -Unique).Count -eq 1) { $portGroup.Group[0] }',
    '}',
    'foreach ($group in ($unique | Group-Object OwningProcess)) {',
    '  $owner=[int]$group.Name',
    '  $name=(Get-Process -Id $owner -ErrorAction SilentlyContinue).ProcessName',
    identifyEngine,
    '  if ($engine) { foreach ($socket in $group.Group) { "$engine $($socket.LocalPort)" } }',
    '}'
].join('\n');

const engines=new Set([...native,...python].map(([name])=>name));
function listener(engine,port) {
    if (!valid(port) || !engines.has(engine)) return;
    return engine==='studio' || engine==='ollama' ? engine+':'+port : 'compatible:'+port+':'+engine;
}
function runSystem(file,args,timeout=3500) {
    return new Promise(resolve=>execFile(file,args,{windowsHide:true,timeout,maxBuffer:4096*1024},
        (err,out)=>resolve(err?null:out)));
}
async function listeners(root=process.platform==='win32' && process.env.SystemRoot,run=runSystem) {
    if (!root || !path.win32.isAbsolute(root) || /^[\\/]{2}/.test(root)) return [];
    const system=path.win32.join(root,'System32');
    const shell=path.win32.join(system,'WindowsPowerShell','v1.0','powershell.exe');
    const output=await run(shell,['-NoProfile','-NonInteractive','-Command',script]);
    const found=new Set();
    if (output!==null) {
        for (const line of output.trim().split(/\r?\n/)) {
            const [engine,port]=line.trim().split(/\s+/);
            const value=listener(engine,Number(port));
            if (value) found.add(value);
        }
    } else {
        // When PowerShell or its networking module is unavailable, use only
        // exact native image names. A bare python.exe never identifies an engine.
        const [tasks,sockets]=await Promise.all([
            run(path.win32.join(system,'tasklist.exe'),['/FO','CSV','/NH']),
            run(path.win32.join(system,'netstat.exe'),['-ano','-p','tcp'])
        ]);
        const names=new Map();
        for (const line of (tasks || '').split(/\r?\n/)) {
            const match=line.match(/^"([^"]+)\.exe","(\d+)"/i);
            if (!match) continue;
            const rule=native.find(([,regex])=>regex.test(match[1]));
            if (rule) names.set(match[2],rule[0]);
        }
        const owners=new Map();
        for (const line of (sockets || '').split(/\r?\n/)) {
            const match=line.match(/^\s*TCP\s+(?:127\.0\.0\.1|0\.0\.0\.0):(\d+)\s+0\.0\.0\.0:0\s+\S+\s+(\d+)\s*$/i);
            if (!match) continue;
            const port=Number(match[1]),pid=match[2];
            owners.set(port,owners.has(port) && owners.get(port)!==pid ? null:pid);
        }
        for (const [port,pid] of owners) {
            const value=listener(names.get(pid),port);
            if (value) found.add(value);
        }
    }
    // Wildcard and loopback listeners can share a port. Do not guess which engine owns it.
    const unique=new Map();
    for (const row of found) {
        const port=row.split(':')[1];
        unique.set(port,unique.has(port) ? null:row);
    }
    return [...unique.values()].filter(Boolean);
}
// Only handles issued by this process can request a stop. Neither the command
// line nor an executable path leaves PowerShell, and no PID comes from the UI.
const controls=new WeakMap();
const controlled=new Set(['polystrata','projectmaya','basalt-ada','inferssd','mistralrs']);
async function controlQuery(target,root,run,stop=false) {
    const {port,engine,pid,started,address}=target;
    if (!valid(port) || !controlled.has(engine) || typeof root!=='string' || !/^[a-z]:[\\/]/i.test(root)) return;
    const shell=path.win32.join(root,'System32','WindowsPowerShell','v1.0','powershell.exe');
    const command=[
        "$ErrorActionPreference='Stop'",
        '$port='+port,
        '$listeners=@(Get-NetTCPConnection -State Listen)',
        '$target=@($listeners | Where-Object LocalPort -eq $port)',
        "if ($target.Count -ne 1 -or $target[0].LocalAddress -notin '127.0.0.1','0.0.0.0','::') {return}",
        '$address=$target[0].LocalAddress',
        address ? "if ($address -ne '"+address+"') {return}":'',
        '$owner=[int]$target[0].OwningProcess',
        'if ($owner -le 4 -or @($listeners | Where-Object OwningProcess -eq $owner).Count -ne 1) {return}',
        pid ? 'if ($owner -ne '+pid+') {return}':'',
        '$p=Get-Process -Id $owner',
        // Retain a handle through the final operation to avoid a PID-reuse race.
        '$null=$p.Handle',
        '$started=$p.StartTime.ToUniversalTime().Ticks',
        started ? 'if ($started -ne '+started+') {return}':'',
        'if ($p.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) {return}',
        '$instance=Get-CimInstance Win32_Process -Filter "ProcessId=$owner"',
        '$account=Invoke-CimMethod -InputObject $instance -MethodName GetOwnerSid',
        'if ($account.ReturnValue -ne 0 -or $account.Sid -ne [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) {return}',
        '$name=$p.ProcessName',
        identifyEngine,
        "if ($p.HasExited -or $engine -ne '"+engine+"') {return}",
        ...(stop ? [
            // Never close a tree, a shared listener, or a process still serving a client.
            'if (@(Get-CimInstance Win32_Process -Filter "ParentProcessId=$owner").Count) {return}',
            'if (@(Get-NetUDPEndpoint | Where-Object OwningProcess -eq $owner).Count) {return}',
            '$connections=@(Get-NetTCPConnection)',
            "$live=@($connections | Where-Object { $_.State -eq 'Listen' -and ($_.LocalPort -eq $port -or $_.OwningProcess -eq $owner) })",
            'if ($live.Count -ne 1 -or $live[0].LocalPort -ne $port -or $live[0].OwningProcess -ne $owner -or $live[0].LocalAddress -ne $target[0].LocalAddress) {return}',
            "if (@($connections | Where-Object { $_.OwningProcess -eq $owner -and $_.State -notin 'Listen','Bound','Closed','TimeWait' }).Count -or $p.HasExited) {return}",
            'if ($p.MainWindowHandle -ne [IntPtr]::Zero) {if (-not $p.CloseMainWindow()) {return}} else {$p.Kill()}',
            'if (-not $p.WaitForExit(3000)) {return}',
            'if (@(Get-NetTCPConnection -State Listen | Where-Object LocalPort -eq $port).Count) {return}'
        ]:[]),
        '"$engine $port $owner $started $address"'
    ].join('\n');
    try {
        const output=await run(shell,['-NoProfile','-NonInteractive','-Command',command],stop?9000:4500);
        const match=output?.trim().match(/^([a-z-]+) (\d+) ([1-9]\d{0,9}) ([1-9]\d{16,18}) (127\.0\.0\.1|0\.0\.0\.0|::)$/);
        if (!match || match[1]!==engine || +match[2]!==port || +match[3]<=4 || +match[3]>0x7fffffff ||
            (pid && (pid!==+match[3] || started!==match[4] || address!==match[5]))) return;
        return Object.freeze({port,engine,pid:+match[3],started:match[4],address:match[5]});
    } catch {}
}
async function acquireControl(port,engine,root=process.platform==='win32' && process.env.SystemRoot,run=runSystem) {
    const handle=await controlQuery({port,engine},root,run);
    if (handle) controls.set(handle,{root,run});
    return handle;
}
async function verifyControl(handle) {
    const saved=controls.get(handle);
    return !!(saved && await controlQuery(handle,saved.root,saved.run) && controls.has(handle));
}
async function releaseControl(handle) {
    const saved=controls.get(handle);
    if (!saved || handle.engine!=='inferssd') return false;
    controls.delete(handle);
    const stopped=await controlQuery(handle,saved.root,saved.run,true);
    // An active connection can veto the stop. Keep the original identity for a verified retry.
    if (!stopped) controls.set(handle,saved);
    return !!stopped;
}
function apiEngine(found,port) {
    const engines=found.filter(row=>row.startsWith('compatible:'+port+':') && !row.endsWith(':pinned')).map(row=>row.split(':')[2]);
    return engines.length===1 && listener(engines[0],port)?.startsWith('compatible:') ? engines[0]:undefined;
}
function candidates(kind,env,defaults,found,configured,limit=12) {
    const compatible=kind==='compatible';
    const explicit=compatible ? (env.GLIMMER_API_PORTS || '').split(',').map(Number):
        kind==='ollama' ? [localPort(env.OLLAMA_HOST)]:
        [localPort(env.LM_STUDIO_HOST || env.LMSTUDIO_HOST) || Number(env.LM_STUDIO_PORT || env.LMSTUDIO_PORT)];
    const live=[],fallback=[];
    for (const row of found) {
        const [backend,port,source]=row.split(':');
        if (backend!==kind || !valid(+port)) continue;
        if (source==='pinned') explicit.push(+port);
        else if (compatible ? engines.has(source):!source) live.push(+port);
        else fallback.push(+port);
    }
    const hints=compatible ? configured:[...configured,defaults[kind]];
    const selected=[...new Set([...explicit,...hints,...live,...fallback].filter(valid))];
    if (selected.length<=limit) return selected;
    // Preserve explicit ports and one client hint before filling the remaining budget
    // with live listeners. Keep their original order for service selection.
    const priority=[...new Set([...explicit,hints[0],...live,...selected].filter(valid))];
    const keep=new Set(priority.slice(0,limit));
    return selected.filter(port=>keep.has(port));
}
function parse(text) {
    // Keep strings intact, including URLs and comment delimiters inside them.
    const without=text.replace(/^\uFEFF/,'').replace(/"(?:[^"\\]|\\.)*"|\/\/[^\n\r]*|\/\*[\s\S]*?\*\//g,s=>s.startsWith('"')?s:' ');
    return JSON.parse(without.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g,s=>s===','?'':s));
}
function compatible(entry) {
    return !entry.kind && !!entry.base && !/\/api\/?$/i.test(entry.base);
}
function configuredPorts(kind,entries,routes) {
    if (kind!=='compatible') return entries.filter(e=>e.kind===kind).map(e=>e.port);
    return entries.filter(e=>compatible(e) && e.models.length).map(e=>originalAPI(routes,e)?.upstream ?? e.port);
}
// Only an exact loopback endpoint may supply a literal client key. Never expand references.
// This private field belongs to the read snapshot, never the model or a saved route.
const clientKey=Symbol('local API credential');
function localAPIKey(entries,port,routes=[],engine) {
    const endpoints=entries.filter(e=>{
        if (!compatible(e)) return false;
        const route=originalAPI(routes,e);
        return route ? route.upstream===port && route.engine===engine:e.port===port;
    });
    if (endpoints.length===1) return endpoints[0][clientKey];
}
function configs(home,env) {
    const dir=env.OPENCODE_CONFIG_DIR || path.join(env.XDG_CONFIG_HOME || path.join(home,'.config'),'opencode');
    const paths=env.OPENCODE_CONFIG ? [env.OPENCODE_CONFIG] : ['opencode.json','opencode.jsonc'].map(n=>path.join(dir,n));
    const result=[],definitions=new Map();
    for (const file of paths) {
        if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file)) continue;
        try {
            const stat=fs.lstatSync(file);
            if (!stat.isFile() || stat.size>2*1024*1024) continue;
            const text=fs.readFileSync(file,'utf8');
            const root=parse(text);
            for (const group of ['providers','provider']) {
                for (const [key,p] of Object.entries(root[group] || {})) {
                    // Count remote and partial overrides before considering local URLs.
                    definitions.set(key,(definitions.get(key) || 0)+1);
                    if (!p || typeof p!=='object' || (p.settings && p.options)) continue;
                    const section=p.settings?'settings':p.options?'options':group==='providers'?'settings':'options';
                    const kind=key==='ollama'?'ollama':key==='lmstudio'?'studio':null;
                    if (p[section]!==undefined && (!p[section] || typeof p[section]!=='object' || Array.isArray(p[section]))) continue;
                    const inherited=new Set(),endpoints=[];
                    for (const [id,value] of Object.entries(p.models || {})) {
                        const name=value?.modelID || value?.id || id;
                        // A model-level URL takes precedence even when the override is remote.
                        if (value?.[section]?.baseURL!==undefined) endpoints.push([value[section],[name],id]);
                        else inherited.add(name);
                    }
                    if (inherited.size || !endpoints.length) endpoints.push([p[section],[...inherited]]);
                    for (const [options,models,modelKey] of endpoints) {
                        const base=options?.baseURL;
                        const match=typeof base==='string' && base.match(/^http:\/\/(127\.0\.0\.1|localhost):(\d{1,5})(?:\/(?:v1|api))?\/?$/i);
                        const port=match ? +match[2] : base===undefined && group==='providers' && kind ? (kind==='studio'?1234:11434):0;
                        const shared=endpoints.length>1;
                        if (!valid(port)) continue;
                        const entry={file,text,group,key,section,port,kind,models,base,modelKey,shared,endpointCount:endpoints.length};
                        const value=options?.apiKey;
                        if (compatible(entry) && typeof value==='string' && !/[{}$]/.test(value))
                            Object.defineProperty(entry,clientKey,{value});
                        result.push(entry);
                    }
                }
            }
        } catch {} // Unreadable or unsupported settings never block local inference.
    }
    return result.filter(entry=>definitions.get(entry.key)===1);
}
// A registry host may contain a port. Only the leaf has a model tag.
function ollamaAlternate(name) {
    const leaf=name.slice(name.lastIndexOf('/')+1);
    if (!leaf.includes(':')) return leaf ? name+':latest':undefined;
    if (/^[^:]+:latest$/.test(leaf)) return name.slice(0,-7);
}
function oneBinding(entries,alias,catalog) {
    const matches=entries.filter(e=>e.models.includes(alias));
    const [entry]=matches;
    if (!entry || matches.some(e=>e.key!==entry.key)) return;
    if (dedicated(entry)) return entry;
    // A shared provider is read-only. Never take over an engine's own port.
    if (!compatible(entry) || catalog.some(m=>m.servicePort===entry.port)) return;
    // configs() omits non-local or invalid URLs. Require the whole group at one address.
    const group=entry.shared ? entries.filter(e=>e.key===entry.key):[entry];
    if (group.length!==entry.endpointCount || group.some(e=>e.base!==entry.base)) return;
    const ids=new Set(catalog.map(m=>m.name));
    if (group.every(e=>e.models.every(id=>id===alias || ids.has(id)))) return entry;
}
function binding(entries,item,catalog=[]) {
    if (!item || item.scoped) return;
    const ollama=item.backend.startsWith('Ollama'),ids=[item.name];
    const alternate=ollama && ollamaAlternate(item.name);
    if (alternate) ids.push(alternate);
    const options=entries.filter(e=>e.models.some(id=>ids.includes(id)) &&
        (!e.kind || (e.kind==='studio' ? item.backend==='LM Studio':ollama)));
    if (options.length!==1) return;
    const [entry]=options;
    if (!catalog.some(m=>m.id!==item.id && ids.includes(m.name))) return entry;
}
// Remember only the upstream behind a successfully rewritten, single-model provider.
// A new provider, a different model or a user-edited port invalidates the association.
function providerID(entry) {
    return JSON.stringify([entry.file,entry.group,entry.key,entry.section,entry.modelKey].filter(v=>v!==undefined));
}
function dedicated(entry) {
    return !entry.shared && entry.models.length===1;
}
function originalAPI(routes,entry) {
    if (!dedicated(entry) || !compatible(entry)) return;
    return routes.find(r=>r.provider===providerID(entry) && r.name===entry.models[0] && r.proxy===entry.port);
}
// Splice only the address. Reparse and verify the whole document before an atomic swap.
function sync(entry,port) {
    if (!entry || entry.port===port) return true;
    if (!valid(port) || !dedicated(entry)) return false;
    const {file,text,group,key,section,base,modelKey}=entry;
    const tmp=file+'.glimmer-'+process.pid+'.tmp';
    let created=false;
    try {
        const expected=parse(text), provider=expected[group][key];
        const p=modelKey===undefined ? provider:provider.models[modelKey];
        const next=base ? base.replace(/:\d+(?=\/|$)/,':'+port) : 'http://127.0.0.1:'+port+'/v1';
        const container=p[section] || p;
        const anchor=base ? /"baseURL"\s*:\s*"([^"]*)"/g : new RegExp(RegExp.escape(JSON.stringify(p[section]?section:key))+'\\s*:\\s*\\{','g');
        const pair='"baseURL": '+JSON.stringify(next);
        const addition=(p[section]?pair:'"'+section+'": {'+pair+'}')+(Object.keys(container).length?', ':'');
        (p[section]??={}).baseURL=next;
        for (const m of text.matchAll(anchor)) {
            // Avoid reparsing the whole document for every unrelated provider.
            if (base && m[1].replaceAll('\\/','/')!==base) continue;
            const replace=base?m[0].replace(/:\d+/,':'+port):m[0]+addition;
            const output=text.slice(0,m.index)+replace+text.slice(m.index+m[0].length);
            if (!isDeepStrictEqual(parse(output),expected)) continue;
            if (!fs.lstatSync(file).isFile() || fs.readFileSync(file,'utf8')!==text) return false;
            fs.writeFileSync(tmp,output,{flag:'wx',mode:0o600});
            created=true;
            if (fs.readFileSync(file,'utf8')!==text) return false;
            fs.renameSync(tmp,file);
            return true;
        }
    } catch {} finally {if (created) try {fs.unlinkSync(tmp);} catch {}}
    return false;
}
module.exports={valid,localPort,configs,configuredPorts,localAPIKey,binding,oneBinding,ollamaAlternate,sync,dedicated,providerID,originalAPI,listeners,apiEngine,candidates,
    acquireControl,verifyControl,releaseControl};
