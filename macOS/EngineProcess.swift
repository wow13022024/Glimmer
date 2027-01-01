import Foundation

enum MemoryCondition {
    case normal, elevated, low

    static func current()->Self? {
        var level:Int32=0
        var length=MemoryLayout.size(ofValue:level)
        guard sysctlbyname("kern.memorystatus_vm_pressure_level",&level,&length,nil,0)==0,level>0 else{return nil}
        let pressure=DispatchSource.MemoryPressureEvent(rawValue:UInt(level))
        return classify(pressure,available:pressure == .warning ? availableBytes():nil,
                        total:ProcessInfo.processInfo.physicalMemory)
    }

    static func classify(_ pressure:DispatchSource.MemoryPressureEvent,available:UInt64?,total:UInt64)->Self? {
        if pressure == .normal {return .normal}
        if pressure == .critical {return .low}
        guard pressure == .warning else{return nil}
        guard let available,total>0,available<=min(total/20,2<<30) else{return .elevated}
        return .low
    }

    // Sample only during a handover. Normal or unavailable readings never delay a load.
    @MainActor static func waitForRelease(while wanted:()->Bool,read:()->Self?) async {
        for _ in 0..<6 {
            guard !Task.isCancelled,wanted(),read() == .low else{return}
            do {try await Task.sleep(for:.milliseconds(100))} catch {return}
        }
    }

    private static func availableBytes()->UInt64? {
        let host=mach_host_self()
        defer {mach_port_deallocate(mach_task_self_,host)}
        var stats=vm_statistics64_data_t()
        let capacity=MemoryLayout.size(ofValue:stats)/MemoryLayout<integer_t>.stride
        var count=mach_msg_type_number_t(capacity)
        let result=withUnsafeMutablePointer(to:&stats) {p in
            p.withMemoryRebound(to:integer_t.self,capacity:capacity) {
                host_statistics64(host,HOST_VM_INFO64,$0,&count)
            }
        }
        guard result==KERN_SUCCESS else{return nil}
        // free_count already includes speculative pages. Allow for reclaimable file cache.
        let speculative=UInt64(stats.speculative_count)
        let cached=min(UInt64(stats.external_page_count),UInt64(stats.inactive_count)+speculative)
        guard stats.free_count>=stats.speculative_count else{return nil}
        return (UInt64(stats.free_count)-speculative+cached)*UInt64(vm_kernel_page_size)
    }
}

// The deadline follows the last completed generation on either listener. Poll
// only if an engine request is still in progress when that deadline arrives.
@MainActor final class EngineIdleTimer {
    private var timer:Task<Void,Never>?
    deinit {timer?.cancel()}
    func cancel() {timer?.cancel();timer=nil}
    func start(interval:Duration,servers:[LANServer],busy:@escaping ()->Bool,park:@escaping ()->Void) {
        cancel()
        let since=ContinuousClock.now
        timer=Task {
            var delay=interval
            while !Task.isCancelled {
                do {try await Task.sleep(for:delay)} catch {return}
                guard !Task.isCancelled else{return}
                if busy() || servers.contains(where:{$0.hasEngineRequests}) {
                    delay=min(.seconds(1),interval)
                    continue
                }
                let last=servers.reduce(since){max($0,$1.lastActivity ?? since)}
                delay=ContinuousClock.now.duration(to:last+interval)
                if delay > .zero {continue}
                park()
                return
            }
        }
    }
}

// Only processes spawned here have an owner pipe, exit continuation or private
// process group. Attached services remain outside this lifecycle.
@MainActor final class EngineProcess {
    private(set) var process:Process?
    private var engineExit:CheckedContinuation<Void,Never>?
    private var strataOwner:FileHandle?
    private var strataDirectory:URL?
    private var engineGroup:pid_t?

    nonisolated static func executable(_ kind:Backend,base:URL,env:[String:String],home:URL)->URL? {
        let gguf=kind == .gguf
        let binary=gguf ? "llama-server":"ollama"
        if #available(macOS 27,*) {
            let bundled=base.appendingPathComponent(gguf ? "lib/ollama/llama-server":"ollama")
            if fm.isExecutableFile(atPath:bundled.path) {return bundled}
        }
        var dirs=["/opt/homebrew/bin","/usr/local/bin",home.path+"/.local/bin"]
        let apps=["/Applications/Ollama.app/Contents/Resources",home.path+"/Applications/Ollama.app/Contents/Resources"]
        if gguf {
            dirs+=["/opt/homebrew/opt/llama.cpp/bin","/usr/local/opt/llama.cpp/bin"]
            dirs+=(apps+["/opt/homebrew/opt/ollama","/usr/local/opt/ollama"]).map{$0+"/lib/ollama"}
        }else {dirs=apps+dirs}
        dirs+=(env["PATH"] ?? "").split(separator:":").map(String.init)
        for dir in dirs where dir.hasPrefix("/") {
            let url=URL(fileURLWithPath:dir).appendingPathComponent(binary)
            if fm.isExecutableFile(atPath:url.path),
               (try? url.resolvingSymlinksInPath().resourceValues(forKeys:[.isRegularFileKey]).isRegularFile)==true {return url}
        }
        return nil
    }
    func launch(_ model:LocalModel,runtime:URL?,profile:StrataProfile?,image:ImageRuntime?,
                port:Int,upstream:Int,contextTokens:Int,splashDataDir:String?,imageScript:URL,workRoot:URL?,
                onExit:@escaping @MainActor (_ requested:Bool,_ usesProfile:Bool)->Void)throws->String? {
        guard process==nil,engineExit==nil,strataDirectory==nil else{throw Issue("请等待上一个引擎退出")}
        var upstreamKey:String?
        // Reclaim the private directory even if setup fails before Process.run().
        defer {if process==nil {try? cleanup()}}
        let p=Process()
        var env=ProcessInfo.processInfo.environment
        for key in env.keys where key.hasPrefix("OLLAMA_") || key.hasPrefix("LLAMA_ARG_") || key.lowercased().hasSuffix("_proxy"){env[key]=nil}
        env["LLAMA_ARG_CORS_ORIGINS"]="localhost";env["NO_PROXY"]="*";env["HF_HUB_OFFLINE"]="1";env["TRANSFORMERS_OFFLINE"]="1"
        let local=["--host","127.0.0.1","--port",String(upstream)]
        switch model.backend{
        case .image:
            guard let image,let workRoot else{throw Issue("请检查图像引擎")}
            let key=UUID().uuidString+UUID().uuidString
            upstreamKey=key
            for name in env.keys where name.hasPrefix("PYTHON") {env[name]=nil}
            env["GLIMMER_IMAGE_KEY"]=key
            env["GLIMMER_IMAGE_WORK_ROOT"]=workRoot.path
            env["HF_HUB_DISABLE_TELEMETRY"]="1"
            if let ffmpeg=image.ffmpeg {
                env["PATH"]=ffmpeg.deletingLastPathComponent().path+":/usr/bin:/bin"
            }
            p.executableURL=image.python
            p.currentDirectoryURL=URL(fileURLWithPath:"/")
            p.standardInput=FileHandle.nullDevice
            var args=["-I",imageScript.path,"--port","0","--exclude-port",String(port),
                      "--model",model.path,"--id",model.name,"--kind",image.kind]
            if let command=image.command {args+=["--engine",command.path]}
            p.arguments=args
        case .ollama:
            p.executableURL=runtime
            p.arguments=["serve"]
            env.merge(["OLLAMA_MODELS":model.path,"OLLAMA_HOST":"127.0.0.1:\(upstream)","OLLAMA_NO_CLOUD":"1","OLLAMA_NOPRUNE":"1","OLLAMA_CONTEXT_LENGTH":"\(contextTokens)","OLLAMA_KEEP_ALIVE":"-1","OLLAMA_MAX_LOADED_MODELS":"1","OLLAMA_NUM_PARALLEL":"1"]){_,v in v}
        case .gguf:
            p.executableURL=runtime
            p.arguments=local+["--offline","-m",model.path,"--alias",model.name,"-c",String(contextTokens),"-np","1"]
            if let projector=model.ggufProjector {p.arguments?.append(contentsOf:["--mmproj",projector])}
        case .mistralrs:
            guard let runtime else{throw Issue("未找到 mistral.rs 请刷新模型列表")}
            p.executableURL=runtime
            p.currentDirectoryURL=URL(fileURLWithPath:"/")
            p.standardInput=FileHandle.nullDevice
            env=AppleCLI.mistralEnvironment(env)
            p.arguments=["serve","-m",model.path,"--format","plain"] + local +
                ["--no-ui","--max-model-len",String(contextTokens),"--max-seqs","1","--token-source","none"]
        case .inferSSD,.strata,.polyStrata,.projectMaya:
            let dir=fm.temporaryDirectory.appendingPathComponent("glimmer-strata-"+UUID().uuidString)
            try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
            strataDirectory=dir
            if model.backend == .inferSSD {
                guard let runtime else{throw Issue("请刷新 InferSSD 模型列表")}
                p.executableURL=runtime
                p.currentDirectoryURL=URL(fileURLWithPath:"/")
                p.arguments=InferSSD.arguments(model,port:upstream,context:contextTokens,directory:dir,environment:&env)
                upstreamKey=env["LLAMA_API_KEY"]
                break
            }
            guard let profile else{throw Issue("请刷新模型列表")}
            let key=UUID().uuidString+UUID().uuidString
            let plan=try profile.prepare(port:upstream,context:contextTokens,directory:dir,apiKey:key,environment:env)
            let owner=Pipe()
            p.standardInput=owner
            strataOwner=owner.fileHandleForWriting
            upstreamKey=key
            p.executableURL=plan.executable
            p.currentDirectoryURL=plan.cwd
            p.arguments=plan.args
            env=plan.environment
        case .basalt,.splash:
            guard let runtime else{throw Issue("引擎不可用 请刷新模型列表")}
            p.executableURL=runtime
            p.currentDirectoryURL=URL(fileURLWithPath:"/")
            p.standardInput=FileHandle.nullDevice
            for key in env.keys where key.hasPrefix("BASALT_") || key.hasPrefix("SPLASH_") || key.hasPrefix("PYTHON") {env[key]=nil}
            env["PYTHONSAFEPATH"]="1"
            env["PYTHONNOUSERSITE"]="1"
            env["HF_HUB_DISABLE_TELEMETRY"]="1"
            let key=UUID().uuidString+UUID().uuidString
            upstreamKey=key
            var args=["serve","--model",AppleCLI.identifier(model)]+local
            if model.backend == .basalt {
                env["BASALT_API_KEY"]=key
                args+=["--model-path",model.path,"--rest","--no-cloud-fallback","--session-log","off"]
            }else{
                env["SPLASH_API_KEY"]=key
                env["SPLASH_DATA_DIR"]=splashDataDir
                args+=["--offline","--max-context",String(contextTokens),"--idle-release","off"]
                if let draft=model.splashDraft {
                    args+=["--model-dir",model.path,"--draft-model",draft]
                    if let projector=model.ggufProjector {args+=["--mmproj",projector]}
                    else if model.modelFormat=="GGUF" {args.append("--language-only")}
                }
            }
            p.arguments=args
        case .mlx:
            guard let runtime else{throw Issue("未选择 MLX 引擎")}
            // Use the entry point's own interpreter even if the app inherited another environment.
            for name in env.keys where name.hasPrefix("PYTHON") || name.hasPrefix("MLX_VLM_") {env[name]=nil}
            p.currentDirectoryURL=URL(fileURLWithPath:"/")
            p.standardInput=FileHandle.nullDevice
            if runtime.lastPathComponent=="mlx_vlm.server" {
                upstreamKey=UUID().uuidString+UUID().uuidString
                env["MLX_VLM_SERVER_API_KEY"]=upstreamKey
                env["MLX_TRUST_REMOTE_CODE"]="false"
                env["HF_TOKEN"]=nil
                env["HUGGING_FACE_HUB_TOKEN"]=nil
                env["HF_HUB_DISABLE_TELEMETRY"]="1"
                env["PYTHONSAFEPATH"]="1"
            }
            p.executableURL=runtime
            p.arguments=local+["--model",model.path]
        default:throw Issue("服务配置无效")
        }
        p.environment=env
        if model.isImage {p.standardOutput=Pipe()}
        else {p.standardOutput=FileHandle.nullDevice}
        p.standardError=FileHandle.nullDevice
        p.terminationHandler={ [weak self] child in Task { @MainActor in
            guard let self,self.process === child else{return}
            // Reap only a private group verified at launch, including orphaned media workers.
            if let group=self.engineGroup {kill(-group,SIGKILL);self.engineGroup=nil}
            self.process=nil
            let exit=self.engineExit
            self.engineExit=nil
            onExit(exit != nil,self.strataDirectory != nil)
            exit?.resume()
        }}
        try p.run()
        process=p
        let pid=p.processIdentifier
        if model.appleCLI || model.backend == .mlx || model.backend == .mistralrs || model.backend == .inferSSD || model.strataFamily || model.isImage,
           pid>1,getpgid(pid)==pid {engineGroup=pid}
        return upstreamKey
    }

    func stop() async {
        guard let p=process else{return}
        var timeout:Task<Void,Never>?
        await withCheckedContinuation { continuation in
            engineExit=continuation
            guard p.isRunning else{return} // terminationHandler is already queued on the main actor
            if let owner=strataOwner {try? owner.close();strataOwner=nil}
            else {p.terminate()}
            timeout=Task { [weak self,weak p] in
                do {try await Task.sleep(for:.seconds(5))} catch {return}
                guard let p,self?.process === p,p.isRunning,p.processIdentifier>0 else{return}
                kill(p.processIdentifier,SIGKILL)
            }
        }
        timeout?.cancel()
    }

    func cleanup() throws {
        try? strataOwner?.close()
        strataOwner=nil
        if let dir=strataDirectory {
            strataDirectory=nil
            if fm.fileExists(atPath:dir.path) {try fm.removeItem(at:dir)}
        }
    }
}
