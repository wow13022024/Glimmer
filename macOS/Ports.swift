import Foundation

// Only a single-model provider that Glimmer actually rewrote can recover an
// upstream this way. Keep these separate from manually pinned API ports.
struct OpenCodeRoute:Codable {
    let provider:String, name:String, owner:String
    let upstream:Int, proxy:Int
}

// Only local HTTP endpoints are eligible. No token, host or URL from a model
// response is ever used to choose a listener or a client configuration file.
struct OpenCodeEndpoint {
    let file:URL, text:String, group:String, key:String, section:String
    let port:Int, backend:Backend?, models:[String], base:String?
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
        var entries=[Self]()
        for path in paths where path.hasPrefix("/") {
            let file=URL(fileURLWithPath:path)
            guard let info=try? file.resourceValues(forKeys:[.isRegularFileKey,.isSymbolicLinkKey,.fileSizeKey]),
                  info.isRegularFile==true,info.isSymbolicLink != true,(info.fileSize ?? Int.max)<=2*1024*1024,
                  let text=try? String(contentsOf:file,encoding:.utf8),let root=parse(text) else{continue}
            for group in ["providers","provider"] {
                for (key,p) in root[group] as? [String:Object] ?? [:] {
                    if p["settings"] != nil && p["options"] != nil {continue}
                    let section=p["settings"] != nil ? "settings":p["options"] != nil ? "options":group=="providers" ? "settings":"options"
                    if p[section] != nil && !(p[section] is Object) {continue}
                    let settings=p[section] as? Object
                    let base=settings?["baseURL"] as? String
                    let kind:Backend?=key=="ollama" ? .external:key=="lmstudio" ? .studio:nil
                    let port:Int
                    if let base,base.lowercased().hasPrefix("http://"),let value=localPort(base),
                       URLComponents(string:base)?.host != "0.0.0.0" {port=value}
                    else if settings?["baseURL"]==nil,group=="providers",let kind {port=kind == .studio ? 1234:11434}
                    else {continue}
                    let models=(p["models"] as? Object ?? [:]).map{ id,value in
                        let m=value as? Object
                        return m?["modelID"] as? String ?? m?["id"] as? String ?? id
                    }
                    entries.append(Self(file:file,text:text,group:group,key:key,section:section,port:port,backend:kind,models:models,base:base))
                }
            }
        }
        return entries
    }
    static func match(_ entries:[Self],_ model:LocalModel)->Self? {
        let kind:Backend=model.backend == .ollama ? .external:model.backend
        let found=entries.filter{($0.backend==nil || $0.backend==kind) && $0.models.contains(model.name)}
        return found.count==1 ? found[0]:nil
    }
    var providerID:String {[file.path,group,key,section].joined(separator:"\0")}
    func originalAPI(_ routes:[OpenCodeRoute])->OpenCodeRoute? {
        guard backend==nil,models.count==1,let base,let path=URLComponents(string:base)?.path,
              !["/api","/api/"].contains(path) else{return nil}
        return routes.first{$0.provider==providerID && $0.name==models[0] && $0.proxy==port &&
            Self.valid($0.upstream) && $0.upstream != port}
    }

    // Splice the one field and compare the entire parsed result before atomic replacement.
    func sync(to target:Int)->Bool {
        if port==target {return true}
        guard models.count==1,Self.valid(target),var root=Self.parse(text),
              var providers=root[group] as? Object,var provider=providers[key] as? Object else{return false}
        var settings=provider[section] as? Object ?? [:]
        let hasSection=provider[section] != nil
        let next=base?.replacingOccurrences(of:":\(port)",with:":\(target)") ?? "http://127.0.0.1:\(target)/v1"
        let anchor=NSRegularExpression.escapedPattern(for:hasSection ? section:key)
        let pattern=base != nil ? #""baseURL"\s*:\s*"[^"]*""# : "\""+anchor+#""\s*:\s*\{"#
        guard let re=try? NSRegularExpression(pattern:pattern) else{return false}
        let pair="\"baseURL\": \"\(next)\""
        let addition=(hasSection ? pair:"\"\(section)\": {"+pair+"}")+((hasSection ? settings:provider).isEmpty ? "":", ")
        settings["baseURL"]=next
        provider[section]=settings
        providers[key]=provider
        root[group]=providers
        for match in re.matches(in:text,range:NSRange(text.startIndex...,in:text)) {
            guard let range=Range(match.range,in:text) else{continue}
            let original=String(text[range])
            let replacement=base != nil ? original.replacingOccurrences(of:":\(port)",with:":\(target)"):original+addition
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
    var byKind=[Backend:[Int]]()
    var engines=[Int:APIEngine]()
    private static let native:[String:APIEngine]=["llama-server":.llama,"koboldcpp":.kobold,"vllm":.vllm,
                                                 "sglang":.sglang,"mlx_lm.server":.mlx,"mlx_lm.server_v2":.mlx,
                                                 "mlx_vlm.server":.vlm,"llamafile":.llamafile,
                                                 "mistralrs":.mistralrs,"mistralrs-server":.mistralrs,
                                                 "basalt":.basalt,"Basalt":.basalt,"BasaltApp":.basalt,"splash":.splash]

    static func output(_ file:String,_ arguments:[String],deadline:DispatchTime)->String {
        guard !Task.isCancelled,DispatchTime.now()<deadline else{return ""}
        let process=Process(),pipe=Pipe(),exited=DispatchSemaphore(value:0)
        process.executableURL=URL(fileURLWithPath:file)
        process.arguments=arguments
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
                return String(decoding:data,as:UTF8.self)
            }
            if count<0 && errno==EINTR {continue}
            guard count>0 else{break}
            data.append(contentsOf:bytes.prefix(count))
        }
        if process.isRunning {kill(process.processIdentifier,SIGKILL)}
        return ""
    }
    static func listeners()->LocalPorts {
        let names=["ollama","LM Studio","llmster","/^python/i"]+native.keys
        let options=["-nP","+c","0","-a","-iTCP","-sTCP:LISTEN"]+names.flatMap{["-c",$0]}+["-Fpcn"]
        let deadline=DispatchTime.now()+5
        return parseListeners(output("/usr/sbin/lsof",options,deadline:deadline)) { pid in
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
    static func pythonEngine(_ command:String,workingDirectory:()->URL? = {nil})->APIEngine? {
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
        func entry<T>(interpreter:Bool=false,module:Bool=false,_ match:(String)->T?)->T? {
            func name(_ value:String)->String {
                if module {return value}
                if value=="serve/server.py" || value.hasSuffix("/serve/server.py") {return "serve/server.py"}
                return (value as NSString).lastPathComponent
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
                return match(name(value))
            }
            if module {return match(String(part))}
            var result=match(name(String(part)))
            if !interpreter,let result {return result}
            let verifyPath = !interpreter || !part.contains("/")
            // In "/My/Python Projects/bin/python3" the first Python is only a directory prefix.
            var remainder=args
            while !part.hasSuffix(".py"),let next=args.popFirst(),next=="-" || !next.hasPrefix("-"),!next.hasPrefix("/") {
                part=next
                if part.contains("/"),let candidate=match(name(String(command[start..<part.endIndex]))) {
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
        guard entry(interpreter:true,{isPython($0) ? $0:nil}) != nil else{return nil}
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
        func engine(_ name:String)->APIEngine? {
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
                let flags=args.prefix(2).map(token)
                return flags.first=="--engine=strata" || flags==["--engine","strata"] ? .strata:nil
            default:return nil
            }
        }
        return entry(module:module,engine)
    }
    static func parseListeners(_ text:String,python:(Int32)->APIEngine? = {_ in nil})->LocalPorts {
        var result=LocalPorts(),pid:Int32?,command="",engine:APIEngine?
        for line in text.split(separator:"\n") {
            if line.first=="p" {pid=Int32(line.dropFirst());command="";engine=nil}
            if line.first=="c" {command=String(line.dropFirst());engine=native[command]}
            guard line.hasPrefix("n127.0.0.1:") || line.hasPrefix("n*:"),
                  let split=line.firstIndex(of:":"),let port=Int(line[line.index(after:split)...]),
                  OpenCodeEndpoint.valid(port) else{continue}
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
                result.engines[port]=engine
                backend = .compatible
            }
            result.byKind[backend,default:[]].append(port)
        }
        return result
    }
    static func candidates(_ kind:Backend,env:[String:String],entries:[OpenCodeEndpoint],found:[Backend:[Int]],cached:[Int]=[],routes:[OpenCodeRoute]=[])->[Int] {
        var seen=Set<Int>()
        func candidates(_ hints:[Int])->[Int] {
            let ports=hints+cached+(found[kind] ?? [])
            return Array(ports.filter{OpenCodeEndpoint.valid($0) && seen.insert($0).inserted}.prefix(12))
        }
        if kind == .compatible {
            let configured=(env["GLIMMER_API_PORTS"] ?? "").split(separator:",").compactMap{Int($0.trimmingCharacters(in:.whitespaces))}
            return candidates(configured+entries.filter{
                $0.backend==nil && !$0.models.isEmpty && !["/api","/api/"].contains(URLComponents(string:$0.base ?? "")?.path)
            }.map{$0.originalAPI(routes)?.upstream ?? $0.port})
        }
        let studio=kind == .studio
        let address=studio ? env["LM_STUDIO_HOST"] ?? env["LMSTUDIO_HOST"]:env["OLLAMA_HOST"]
        let hint=OpenCodeEndpoint.localPort(address) ?? (studio ? Int(env["LM_STUDIO_PORT"] ?? env["LMSTUDIO_PORT"] ?? ""):nil)
        let configured=entries.filter{$0.backend==kind}.map(\.port)
        return candidates([hint].compactMap{$0}+configured+[studio ? 1234:11434])
    }
}
