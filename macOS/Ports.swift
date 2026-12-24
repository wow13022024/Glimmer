import Foundation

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

enum LocalPorts {
    static func listeners()->[Backend:[Int]] {
        let process=Process(),pipe=Pipe()
        process.executableURL=URL(fileURLWithPath:"/usr/sbin/lsof")
        process.arguments=["-nP","-a","-iTCP","-sTCP:LISTEN","-c","ollama","-c","LM Studio","-c","llmster","-c","llama-server","-c","koboldcpp","-c","vllm","-c","mlx_lm.server","-Fpcn"]
        process.standardOutput=pipe
        process.standardError=FileHandle.nullDevice
        do {try process.run()} catch{return [:]}
        let data=pipe.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        return parseListeners(String(decoding:data,as:UTF8.self))
    }
    static func parseListeners(_ text:String)->[Backend:[Int]] {
        var result=[Backend:[Int]](),backend:Backend?
        for line in text.split(separator:"\n") {
            if line.first=="p" {backend=nil}
            if line=="collama" {backend = .external}
            if ["cLM Studio","cLM Studio Helper","cllmster"].contains(line) {backend = .studio}
            if ["cllama-server","ckoboldcpp","cvllm","cmlx_lm.server"].contains(line) {backend = .compatible}
            if let backend,line.hasPrefix("n127.0.0.1:") || line.hasPrefix("n*:"),
               let last=line.split(separator:":").last,let port=Int(last),OpenCodeEndpoint.valid(port) {
                result[backend,default:[]].append(port)
            }
        }
        return result
    }
    static func candidates(_ kind:Backend,env:[String:String],entries:[OpenCodeEndpoint],found:[Backend:[Int]],cached:[Int]=[])->[Int] {
        var seen=Set<Int>()
        func candidates(_ hints:[Int])->[Int] {
            let ports=hints+cached+(found[kind] ?? [])
            return Array(ports.filter{OpenCodeEndpoint.valid($0) && seen.insert($0).inserted}.prefix(12))
        }
        if kind == .compatible {
            let configured=(env["GLIMMER_API_PORTS"] ?? "").split(separator:",").compactMap{Int($0.trimmingCharacters(in:.whitespaces))}
            return candidates(configured+entries.filter{$0.backend==nil}.map(\.port))
        }
        let studio=kind == .studio
        let address=studio ? env["LM_STUDIO_HOST"] ?? env["LMSTUDIO_HOST"]:env["OLLAMA_HOST"]
        let hint=OpenCodeEndpoint.localPort(address) ?? (studio ? Int(env["LM_STUDIO_PORT"] ?? env["LMSTUDIO_PORT"] ?? ""):nil)
        let configured=entries.filter{$0.backend==kind}.map(\.port)
        return candidates([hint].compactMap{$0}+configured+[studio ? 1234:11434])
    }
}
