import Foundation

// Only a single-model provider that Glimmer actually rewrote can recover an
// upstream this way. Keep these separate from manually pinned API ports.
struct OpenCodeRoute:Codable {
    let provider:String, name:String, owner:String
    let upstream:Int, proxy:Int
    var engine:APIEngine?
}

// Only local HTTP endpoints are eligible. No token, host or URL from a model
// response is ever used to choose a listener or a client configuration file.
struct OpenCodeEndpoint {
    let file:URL, text:String, group:String, key:String, section:String
    let port:Int, backend:Backend?, models:[String], base:String?
    let modelKey:String?, endpointCount:Int
    fileprivate let compatible:Bool
    private let literalKey:String?
    var dedicated:Bool {endpointCount==1 && models.count==1}
    static func valid(_ port:Int)->Bool {(1024...65535).contains(port)}
    static func localPort(_ address:String?) -> Int? {
        guard let address,let url=URLComponents(string:address.contains("://") ? address:"http://"+address),
              url.scheme?.lowercased()=="http",["127.0.0.1","localhost","0.0.0.0"].contains(url.host?.lowercased()),
              url.user==nil,url.password==nil,url.query==nil,url.fragment==nil,
              ["","/","/v1","/v1/","/api","/api/"].contains(url.path),
              let port=url.port,valid(port) else{return nil}
        return port
    }
    private static func parse(_ text:String)->Object? {
        try? JSONSerialization.jsonObject(with:Data(text.utf8),options:.json5Allowed) as? Object
    }
    static func read(home:URL,env:[String:String])->[Self] {
        let config=env["XDG_CONFIG_HOME"] ?? home.appendingPathComponent(".config").path
        let dir=env["OPENCODE_CONFIG_DIR"] ?? config+"/opencode"
        let paths=env["OPENCODE_CONFIG"].map{[$0]} ?? [dir+"/opencode.json",dir+"/opencode.jsonc"]
        var entries=[Self](),definitions=[String:Int]()
        for path in paths where path.hasPrefix("/") {
            let file=URL(fileURLWithPath:path)
            guard let info=try? file.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey]),
                  info.isRegularFile==true,info.isSymbolicLink != true,(info.fileSize ?? Int.max)<=2*1024*1024,
                  let text=try? String(contentsOf:file,encoding:.utf8),let root=parse(text) else{continue}
            for group in ["providers","provider"] {
                for (key,value) in root[group] as? Object ?? [:] {
                    // Count remote and partial overrides before considering local URLs.
                    definitions[key,default:0]+=1
                    guard let p=value as? Object else{continue}
                    if p["settings"] != nil && p["options"] != nil {continue}
                    let section=p["settings"] != nil ? "settings":p["options"] != nil ? "options":group=="providers" ? "settings":"options"
                    if p[section] != nil && !(p[section] is Object) {continue}
                    let kind:Backend?=key=="ollama" ? .external:key=="lmstudio" ? .studio:nil
                    var inherited=Set<String>(),endpoints=[(Object?,[String],String?)]()
                    for (id,value) in p["models"] as? Object ?? [:] {
                        let m=value as? Object
                        let name=m?["modelID"] as? String ?? m?["id"] as? String ?? id
                        // An explicit model URL shadows the provider even if it is remote.
                        if let options=m?[section] as? Object,options["baseURL"] != nil {
                            endpoints.append((options,[name],id))
                        }else{inherited.insert(name)}
                    }
                    if !inherited.isEmpty || endpoints.isEmpty {endpoints.append((p[section] as? Object,Array(inherited),nil))}
                    for (settings,ids,modelKey) in endpoints {
                        let base=settings?["baseURL"] as? String
                        let port:Int
                        if let base,base.lowercased().hasPrefix("http://"),let value=localPort(base),
                           URLComponents(string:base)?.host != "0.0.0.0" {port=value}
                        else if settings?["baseURL"]==nil,group=="providers",let kind {port=kind == .studio ? 1234:11434}
                        else {continue}
                        let compatible=kind==nil && base != nil && !["/api","/api/"].contains(URLComponents(string:base ?? "")?.path)
                        entries.append(Self(file:file,text:text,group:group,key:key,section:section,port:port,backend:kind,
                                            models:ids,base:base,modelKey:modelKey,endpointCount:endpoints.count,
                                            compatible:compatible,literalKey:compatible ? settings?["apiKey"] as? String:nil))
                    }
                }
            }
        }
        return entries.filter{definitions[$0.key]==1}
    }
    static func localAPIKey(_ entries:[Self],port:Int,routes:[OpenCodeRoute],engine:APIEngine)->String? {
        let matches=entries.filter{entry in
            guard entry.compatible else{return false}
            if let route=entry.originalAPI(routes) {return route.upstream==port && route.engine==engine}
            return entry.port==port
        }
        guard matches.count==1,let value=matches.first?.literalKey,
              !value.contains(where:{"{}$".contains($0)}) else{return nil}
        return value
    }
    static func one(_ entries:[Self],catalog:[LocalModel])->Self? {
        let matches=entries.filter{$0.models.contains(LANAccess.alias)}
        guard let entry=matches.first,matches.allSatisfy({$0.key==entry.key}) else{return nil}
        if entry.dedicated {return entry}
        // A shared provider is read-only. Never take over an engine's own port.
        guard entry.compatible,!catalog.contains(where:{$0.servicePort==entry.port}) else{return nil}
        // read() omits non-local or invalid URLs. Require the whole group at one address.
        let group=entries.filter{$0.key==entry.key}
        guard group.count==entry.endpointCount,group.allSatisfy({$0.base==entry.base}) else{return nil}
        let publicIDs=Set(catalog.map(\.name))
        return group.allSatisfy{$0.models.allSatisfy{$0==LANAccess.alias || publicIDs.contains($0)}} ? entry:nil
    }
    static func match(_ entries:[Self],_ model:LocalModel,catalog:[LocalModel]=[])->Self? {
        guard model.separateService != true else{return nil}
        let kind:Backend=model.backend == .ollama ? .external:model.backend
        var ids=[model.name]
        if kind == .external,let alternate=ollamaAlternate(model.name) {ids.append(alternate)}
        let found=entries.filter{($0.backend==nil || $0.backend==kind) && $0.models.contains(where:ids.contains)}
        guard found.count==1,!catalog.contains(where:{$0.id != model.id && ids.contains($0.name)}) else{return nil}
        return found[0]
    }
    private func container(_ provider:Object)->Object? {
        guard let modelKey else{return provider}
        return (provider["models"] as? Object)?[modelKey] as? Object
    }
    var providerID:String {[file.path,group,key,section,modelKey].compactMap{$0}.joined(separator:"\0")}
    func originalAPI(_ routes:[OpenCodeRoute])->OpenCodeRoute? {
        guard compatible,dedicated else{return nil}
        return routes.first{$0.provider==providerID && $0.name==models[0] && $0.proxy==port &&
            Self.valid($0.upstream) && $0.upstream != port}
    }

    // Splice the one field and compare the entire parsed result before atomic replacement.
    func sync(to target:Int)->Bool {
        if port==target {return true}
        guard dedicated,Self.valid(target),var root=Self.parse(text),
              var providers=root[group] as? Object,var provider=providers[key] as? Object,
              var scope=container(provider) else{return false}
        var settings=scope[section] as? Object ?? [:]
        let hasSection=scope[section] != nil
        let next=base?.replacingOccurrences(of:#":\d+"#,with:":\(target)",options:.regularExpression) ?? "http://127.0.0.1:\(target)/v1"
        let anchor=NSRegularExpression.escapedPattern(for:hasSection ? section:key)
        let pattern=base != nil ? #""baseURL"\s*:\s*"([^"]*)""# : "\""+anchor+#""\s*:\s*\{"#
        guard let re=try? NSRegularExpression(pattern:pattern) else{return false}
        let pair="\"baseURL\": \"\(next)\""
        let addition=(hasSection ? pair:"\"\(section)\": {"+pair+"}")+((hasSection ? settings:provider).isEmpty ? "":", ")
        settings["baseURL"]=next
        scope[section]=settings
        if let modelKey,var specs=provider["models"] as? Object {
            specs[modelKey]=scope
            provider["models"]=specs
        }else{provider=scope}
        providers[key]=provider
        root[group]=providers
        for match in re.matches(in:text,range:NSRange(text.startIndex...,in:text)) {
            guard let range=Range(match.range,in:text) else{continue}
            let original=String(text[range])
            if let base {
                // Only reparse candidate URLs, preserving JSON slash escapes in the original.
                guard let value=Range(match.range(at:1),in:text),
                      text[value].replacingOccurrences(of:#"\/"#,with:"/")==base else{continue}
            }
            let replacement=base != nil ? original.replacingOccurrences(of:#":\d+"#,with:":\(target)",options:.regularExpression):original+addition
            let result=text.replacingCharacters(in:range,with:replacement)
            guard result != text,let parsed=Self.parse(result),(parsed as NSDictionary).isEqual(to:root) else{continue}
            do {
                guard try file.resourceValues(forKeys:[.isSymbolicLinkKey]).isSymbolicLink != true,
                      try Data(contentsOf:file)==Data(text.utf8) else{return false}
                try Data(result.utf8).write(to:file,options:.atomic)
                return true
            }catch{return false}
        }
        return false
    }
}

struct LocalPorts {
    // Scope upstream credentials to the engine that actually owns the loopback listener.
    static func serviceKey(_ port:Int,engines:[Int:APIEngine],entries:[OpenCodeEndpoint]?,home:URL,
                           env:[String:String],routes:[OpenCodeRoute])->String? {
        guard let engine=engines[port] else{return nil}
        let variable:String
        switch engine {
        case .polyStrata:variable="STRATA_API_KEY"
        case .projectMaya:variable="MAYA_API_KEY"
        case .inferSSD:variable="LLAMA_API_KEY"
        case .basaltAda:variable="BASALT_ADA_API_KEY"
        default:return nil
        }
        let unique = !engines.contains{$0.key != port && $0.value==engine}
        var raw=unique ? env[variable]?.components(separatedBy:",").first:nil
        if raw?.isEmpty != false,engine == .polyStrata || engine == .projectMaya {
            raw=StrataProfile.configuredKey(engine == .polyStrata ? .polyStrata:.projectMaya,port:port,environment:env,userHome:home)
        }
        if raw?.isEmpty != false {
            raw=OpenCodeEndpoint.localAPIKey(entries ?? OpenCodeEndpoint.read(home:home,env:env),port:port,routes:routes,engine:engine)
        }
        guard let value=raw?.trimmingCharacters(in:.whitespacesAndNewlines),
              (1...4096).contains(value.utf8.count),value.utf8.allSatisfy({(33...126).contains($0)}),
              !["none","null","off"].contains(value.lowercased()) else{return nil}
        return value
    }

    var byKind=[Backend:[Int]]()
    var engines=[Int:APIEngine]()
    private var owners=[Int:Set<pid_t>]()
    // Observing the process exiting does not authorize unloading its model.
    func fileWorker(_ port:Int)->pid_t? {
        guard engines[port]?.fileBackend != nil,let ids=owners[port],ids.count==1,
              let pid=ids.first,pid>1,pid != getpid() else{return nil}
        return pid
    }
    struct Control:Equatable,Sendable {
        let port:Int,engine:APIEngine,pid:pid_t,started:UInt64
        private static func stamp(_ pid:pid_t)->UInt64? {
            var info=proc_bsdinfo()
            let size=Int32(MemoryLayout.size(ofValue:info))
            guard pid>1,pid != getpid(),proc_pidinfo(pid,PROC_PIDTBSDINFO,0,&info,size)==size,
                  info.pbi_uid==getuid(),info.pbi_ruid==getuid() else{return nil}
            return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
        }
        static func capture(_ port:Int,_ found:LocalPorts)->Self? {
            guard let engine=found.engines[port],[.polyStrata,.projectMaya,.inferSSD,.basaltAda,.mistralrs].contains(engine),
                  let ids=found.owners[port],ids.count==1,let pid=ids.first,let started=stamp(pid),
                  !found.owners.contains(where:{$0.key != port && $0.value.contains(pid)}) else{return nil}
            return Self(port:port,engine:engine,pid:pid,started:started)
        }
        func current()->Bool {Self.capture(port,LocalPorts.listeners())==self}

        // A standalone InferSSD worker has no unload route. Never signal a router or an active worker.
        func stopWorker()async->Bool {
            guard engine == .inferSSD,current() else{return false}
            let sockets=LocalPorts.output("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-i","-FntT"],deadline:.now()+2)
            let names=sockets.split(separator:"\n").filter{$0.hasPrefix("n")}
            guard names.count==1,["n127.0.0.1:\(port)","n*:\(port)"].contains(String(names[0])),
                  sockets.contains("TST=LISTEN"),Self.stamp(pid)==started,kill(pid,SIGTERM)==0 else{return false}
            for _ in 0..<50 {
                try? await Task.sleep(for:.milliseconds(100))
                if Self.stamp(pid) != started {return true}
            }
            return false
        }
    }
    private static let native:[String:APIEngine]=["llama-server":.llama,"koboldcpp":.kobold,"vllm":.vllm,
                                                 "sglang":.sglang,"mlx_lm.server":.mlx,"mlx_lm.server_v2":.mlx,
                                                 "mlx_vlm.server":.vlm,"llamafile":.llamafile,
                                                 "mistralrs":.mistralrs,"mistralrs-server":.mistralrs,"inferssd-server":.inferSSD,
                                                 "basalt":.basalt,"Basalt":.basalt,"BasaltApp":.basalt,"splash":.splash]

    static func output(_ file:String,_ arguments:[String],deadline:DispatchTime,limit:Int=Int.max,environment:[String:String]?=nil)->String {
        guard !Task.isCancelled,DispatchTime.now()<deadline else{return ""}
        let process=Process(),pipe=Pipe(),exited=DispatchSemaphore(value:0)
        process.executableURL=URL(fileURLWithPath:file)
        process.arguments=arguments
        if let environment {
            process.environment=environment
            process.currentDirectoryURL=URL(fileURLWithPath:"/")
        }
        process.standardInput=FileHandle.nullDevice
        process.standardOutput=pipe
        process.standardError=FileHandle.nullDevice
        process.terminationHandler={_ in exited.signal()}
        do {try process.run()} catch{return ""}
        // Drain large results while the child runs. EOF and exit can arrive in either order.
        let reader=pipe.fileHandleForReading
        defer {try? reader.close()}
        var fd=pollfd(fd:reader.fileDescriptor,events:Int16(POLLIN),revents:0)
        var bytes=[UInt8](repeating:0,count:8192),data=Data()
        while !Task.isCancelled {
            let now=DispatchTime.now()
            guard now<deadline else{break}
            let ms=Int32(min(100,(deadline.uptimeNanoseconds-now.uptimeNanoseconds)/1_000_000+1))
            let ready=poll(&fd,1,ms)
            if ready==0 || (ready<0 && errno==EINTR) {continue}
            guard ready>0 else{break}
            let count=Darwin.read(fd.fd,&bytes,bytes.count)
            if count==0 {
                guard exited.wait(timeout:deadline) == .success else{break}
                if environment != nil && process.terminationStatus != 0 {return ""}
                return String(decoding:data,as:UTF8.self)
            }
            if count<0 && errno==EINTR {continue}
            guard count>0,count<=limit-data.count else{break}
            data.append(contentsOf:bytes.prefix(count))
        }
        if process.isRunning {kill(process.processIdentifier,SIGKILL)}
        return ""
    }
    static func listeners()->LocalPorts {
        // Keep unknown listener names here. A second process can own the same loopback
        // port as a wildcard listener and must veto automatic engine identification.
        let options=["-nP","+c","0","-iTCP","-sTCP:LISTEN","-Fpcn"]
        let deadline=DispatchTime.now()+5
        return parseListeners(output("/usr/sbin/lsof",options,deadline:deadline,limit:4*1024*1024)) { pid in
            // Inspect only a listening Python process. Do not store command lines or read its environment.
            let command=output("/bin/ps",["-ww","-p",String(pid),"-o","command="],deadline:deadline)
            return pythonEngine(command) {
                // Only needed for an ambiguous relative path containing spaces.
                let cwd=output("/usr/sbin/lsof",["-nP","-a","-p",String(pid),"-d","cwd","-Fn"],deadline:deadline)
                guard let line=cwd.split(separator:"\n").first(where:{$0.hasPrefix("n/")}) else{return nil}
                return URL(fileURLWithPath:String(line.dropFirst()),isDirectory:true)
            }
        }
    }
    private static func isPython(_ name:String)->Bool {
        name.lowercased().wholeMatch(of:#/python(?:[0-9]+(?:\.[0-9]+)*)?/#) != nil
    }
    static func pythonEngine(_ command:String,polyHome:String?=ProcessInfo.processInfo.environment["POLYSTRATA_HOME"],
                             workingDirectory:()->URL? = {nil})->APIEngine? {
        var args=command.split(whereSeparator:\.isWhitespace)[...]
        lazy var cwd=workingDirectory()
        func isFile(_ path:String)->Bool {
            let file:URL
            if path.hasPrefix("/") {file=URL(fileURLWithPath:path,isDirectory:false)}
            else if let cwd {file=cwd.appendingPathComponent(path,isDirectory:false)}
            else {return false}
            return regularSize(file) != nil
        }
        // ps flattens argv, including spaces inside paths. Never skip an option, another
        // absolute path or a script to find an engine name among its arguments.
        func entry<T>(interpreter:Bool=false,module:Bool=false,_ match:(String,String)->T?)->T? {
            func identify(_ value:String)->T? {
                if module {return match(value,value)}
                if value=="serve/server.py" || value.hasSuffix("/serve/server.py") {return match("serve/server.py",value)}
                return match((value as NSString).lastPathComponent,value)
            }
            guard var part=args.popFirst(),part.first != "-" else{return nil}
            let start=part.startIndex
            if let quote=part.first,quote=="\"" || quote=="'" {
                part=part.dropFirst()
                while part.last != quote {
                    guard let next=args.popFirst() else{return nil}
                    part=next
                }
                let value=String(command[start..<part.endIndex].dropFirst().dropLast())
                return identify(value)
            }
            if module {return identify(String(part))}
            var result=identify(String(part))
            if !interpreter,let result {return result}
            let verifyPath = !interpreter || !part.contains("/")
            // In "/My/Python Projects/bin/python3" the first Python is only a directory prefix.
            var remainder=args
            while !part.hasSuffix(".py"),let next=args.popFirst(),next=="-" || !next.hasPrefix("-"),!next.hasPrefix("/") {
                part=next
                if part.contains("/"),let candidate=identify(String(command[start..<part.endIndex])) {
                    // A trailing argument like x/mlx_lm.server isn't part of the script path.
                    if verifyPath && !isFile(String(command[start..<part.endIndex])) {break}
                    if !interpreter {return candidate}
                    result=candidate
                    remainder=args
                }
            }
            args=remainder
            return result
        }
        guard let interpreter=entry(interpreter:true,{isPython($0) ? $1:nil}) else{return nil}
        func token(_ value:Substring)->Substring {
            if let q=value.first,q=="\"" || q=="'",value.last==q {return value.dropFirst().dropLast()}
            return value
        }
        while let flag=args.first.map(token) {
            if flag.wholeMatch(of:#/-(?:[uEsBIOSqP]+|Xutf8(?:=[01])?)/#) != nil {args=args.dropFirst()}
            else if flag=="-X",let mode=args.dropFirst().first,token(mode).wholeMatch(of:#/utf8(?:=[01])?/#) != nil {args=args.dropFirst(2)}
            else {break}
        }
        let module=args.first.map(token)=="-m"
        if module {args.removeFirst()}
        func engine(_ name:String,_ script:String)->APIEngine? {
            let action=args.first.map(token)
            switch name {
            case "mlx_lm.server","mlx_lm.server_v2":return .mlx
            case "mlx_lm" where action=="server" || action=="server_v2":return .mlx
            case "mlx_vlm.server":return .vlm
            case "mlx_vlm" where action=="server":return .vlm
            case "llama_cpp.server":return .llama
            case "koboldcpp","koboldcpp.py":return .kobold
            case "vllm.entrypoints.openai.api_server":return .vllm
            case "vllm","vllm.entrypoints.cli.main":return action=="serve" ? .vllm:nil
            case "sglang.launch_server","sglang.srt.entrypoints.http_server":return .sglang
            case "sglang","sglang.cli.main":return action=="serve" ? .sglang:nil
            case "server.server" where module:
                // Splash launches Python and a separate Metal binary. The module name alone is generic.
                let flags=args.map(token)
                guard let model=flags.firstIndex(of:"--model"),model>0,
                      let binary=flags.firstIndex(of:"--binary"),binary>model+1,
                      let port=flags.firstIndex(of:"--port"),port>binary+1,port+1<flags.count,
                      Int(flags[port+1]).map(OpenCodeEndpoint.valid)==true else{return nil}
                let file=flags[(binary+1)..<port].joined(separator:" ").trimmingCharacters(in:CharacterSet(charactersIn:"\"'"))
                return file.hasPrefix("/") && (file.hasSuffix("/engine/splash") || file.hasSuffix("/build/splash")) ? .splash:nil
            case "strata.py" where !module && action=="serve":return .strata
            case "serve.server" where module, "serve/server.py" where !module:
                // Neither a generic server nor an engine name in a later argument is enough.
                guard let first=args.first else{return nil}
                func optionPath(_ option:String,_ args:ArraySlice<Substring>)->String? {
                    guard let head=args.first.map(token) else{return nil}
                    var rest=args.dropFirst(),path:Substring
                    if head==option,let next=rest.popFirst() {path=next}
                    else if head.hasPrefix(option+"=") {path=head.dropFirst(option.count+1)}
                    else {return nil}
                    // ps flattens spaces inside a path. Stop at another option or absolute path.
                    let tail=rest.prefix{!token($0).hasPrefix("-") && !token($0).hasPrefix("/")}
                    return command[path.startIndex..<(tail.last?.endIndex ?? path.endIndex)].trimmingCharacters(in:CharacterSet(charactersIn:"\"'"))
                }
                if module,let bin=optionPath("--engine-bin",args)?.lowercased(),bin.hasPrefix("/"),
                   bin.hasSuffix("/bin/basalt"),let folder=bin.split(separator:"/").dropLast(2).last,
                   folder.wholeMatch(of:#/\.?basalt(?:-v?\d+(?:\.\d+)*)?[-_ ]ada(?:[-_. ][\w.-]+)?/#) != nil {
                    return .basaltAda
                }
                let flags=args.prefix(2).map(token)
                if flags.first=="--engine=maya" || flags==["--engine","maya"] {return .projectMaya}
                guard flags.first=="--engine=strata" || flags==["--engine","strata"] else{return nil}
                // PolyStrata and older Maya launches retain the original engine flag.
                let launcher=command[..<first.startIndex].lowercased()
                if launcher.contains(#/(?:^|/)polystrata(?:-main)?/(?:terminal/)?(?:serve/server\.py|\.venv/bin/python[\d.]*)(?:["']|\s)/#) {return .polyStrata}
                if launcher.contains(#/(?:^|/)project-maya(?:-main)?/(?:serve/server\.py|\.venv/bin/python[\d.]*)(?:["']|\s)/#) {return .projectMaya}
                let rest=args.dropFirst(flags.first=="--engine=strata" ? 1:2)
                let config=optionPath("--config",rest)
                if config?.lowercased().contains(#/(?:^|/)polystrata(?:-main)?/(?:terminal/)?strata-[\w.-]+\.json$/#)==true {return .polyStrata}
                // A renamed checkout still has terminal/ next to the PolyStrata launcher.
                for path in [script,interpreter,config ?? ""] where path.hasPrefix("/") && !path.hasPrefix("//") {
                    guard let match=path.wholeMatch(of:#/(/.+/terminal)/(?:serve/server\.py|\.venv/bin/python[\d.]*|strata-[\w.-]+\.json)/#) else{continue}
                    let control=URL(fileURLWithPath:String(match.1),isDirectory:true)
                    let repo=control.deletingLastPathComponent()
                    if let polyHome,polyHome.hasPrefix("/"),[control.path,repo.path].contains(URL(fileURLWithPath:polyHome,isDirectory:true).path) {return .polyStrata}
                    let marker=repo.appendingPathComponent("polystrata.py")
                    if Catalog.localItem(marker),regularSize(marker) != nil {return .polyStrata}
                }
                return .strata
            default:return nil
            }
        }
        return entry(module:module,engine)
    }
    static func parseListeners(_ text:String,python:(Int32)->APIEngine? = {_ in nil})->LocalPorts {
        var result=LocalPorts(),pid:Int32?,owner:Int32?,command="",engine:APIEngine?
        var conflicts=Set<Int>(),seen=[Int:Backend]()
        for line in text.split(separator:"\n") {
            if line.first=="p" {pid=Int32(line.dropFirst());owner=pid;command="";engine=nil}
            if line.first=="c" {command=String(line.dropFirst());engine=native[command]}
            guard line.hasPrefix("n127.0.0.1:") || line.hasPrefix("n*:"),
                  let split=line.firstIndex(of:":"),let port=Int(line[line.index(after:split)...]),
                  OpenCodeEndpoint.valid(port) else{continue}
            if let owner {
                result.owners[port,default:[]].insert(owner)
                if result.owners[port]?.count != 1 {conflicts.insert(port);continue}
            }
            let backend:Backend
            switch command {
            case "ollama":backend = .external
            case "LM Studio","LM Studio Helper","llmster":backend = .studio
            default:
                if let processID=pid,processID>0,isPython(command) {
                    engine=python(processID)
                    pid=nil
                }
                guard let engine else{continue}
                if let prior=result.engines[port],prior != engine {conflicts.insert(port)}
                result.engines[port]=engine
                backend = .compatible
            }
            // Wildcard and loopback listeners may belong to different engines.
            if let previous=seen.updateValue(backend,forKey:port) {
                if previous != backend {conflicts.insert(port)}
                continue
            }
            result.byKind[backend,default:[]].append(port)
        }
        if !conflicts.isEmpty {
            for port in conflicts {result.engines[port]=nil}
            result.byKind=result.byKind.mapValues{$0.filter{!conflicts.contains($0)}}
        }
        return result
    }
    static func candidates(_ kind:Backend,env:[String:String],entries:[OpenCodeEndpoint],found:[Backend:[Int]],cached:[Int]=[],routes:[OpenCodeRoute]=[])->[Int] {
        var seen=Set<Int>()
        func candidates(_ hints:[Int],explicit:[Int]=[])->[Int] {
            let live=found[kind] ?? []
            let ports=(explicit+hints+live).filter{OpenCodeEndpoint.valid($0) && seen.insert($0).inserted}
            guard ports.count>12 else{return ports}
            // Protect manual ports and the first client hint, then prefer live listeners
            // over stale aliases without changing the order of the retained candidates.
            var keep=Set<Int>()
            for port in explicit+Array(hints.prefix(1))+live+ports where OpenCodeEndpoint.valid(port) {
                keep.insert(port)
                if keep.count==12 {break}
            }
            return ports.filter(keep.contains)
        }
        if kind == .compatible {
            let configured=(env["GLIMMER_API_PORTS"] ?? "").split(separator:",").compactMap{Int($0.trimmingCharacters(in:.whitespaces))}
            return candidates(entries.filter{
                $0.compatible && !$0.models.isEmpty
            }.map{$0.originalAPI(routes)?.upstream ?? $0.port},explicit:configured+cached)
        }
        let studio=kind == .studio
        let address=studio ? env["LM_STUDIO_HOST"] ?? env["LMSTUDIO_HOST"]:env["OLLAMA_HOST"]
        let hint=OpenCodeEndpoint.localPort(address) ?? (studio ? Int(env["LM_STUDIO_PORT"] ?? env["LMSTUDIO_PORT"] ?? ""):nil)
        let configured=entries.filter{$0.backend==kind}.map(\.port)
        return candidates(configured+[studio ? 1234:11434]+cached,explicit:[hint].compactMap{$0})
    }
}
