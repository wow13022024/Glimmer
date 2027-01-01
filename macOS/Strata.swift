import Foundation

// A Strata model is a saved run configuration plus a matching local Metal component.
// The file name of a prepared GGUF (often trunk40.gguf) is not its API identity.
struct StrataProfile:Sendable,Equatable {
    let name:String
    let file:String
    let size:Int64
    let maxContext:Int
    let quant:String?
    let vision:Bool
    let port:Int?
    private let control:URL
    private let store:URL
    private let config:Data
    private(set) var backend:Backend = .strata
    var detectedTags:[String]? = nil
    var reasoningLevels:[String]? = nil
    var defaultReasoningLevel:String? = nil

    private static func draftTags(mtp:Bool,dflash:Bool=false)->[String]? {
        let tags=(dflash ? ["dflash"]:[])+(mtp ? ["mtp"]:[])
        return tags.isEmpty ? nil:tags
    }

    private static func path(_ value:String?)->URL? {
        guard let value,value.hasPrefix("/"),!value.hasPrefix("//"),!value.contains("\0") else{return nil}
        return URL(fileURLWithPath:value).resolvingSymlinksInPath().standardizedFileURL
    }
    private static func read(_ url:URL)->Object? {
        guard Catalog.localItem(url),let size=regularSize(url),size>0,size<=1_048_576 else{return nil}
        return dict(url)
    }
    private static func present(_ url:URL)->Bool {
        let real=url.resolvingSymlinksInPath()
        return Catalog.localItem(real) && (regularSize(real) ?? 0)>0
    }
    private static func release(_ name:String)->Bool {
        name.range(of:#"^[0-9]+(?:\.[0-9]+)+(?:[-+][a-zA-Z0-9._-]+)?$"#,options:.regularExpression) != nil
    }

    // Configuration files cannot choose a Python interpreter. Use Control from
    // the component store, the official Terminal installer or the signed app's layout.
    private static func runtime(_ store:URL,_ root:URL,_ home:URL,_ preferred:String?,_ explicit:URL?)->URL? {
        let controls=store.appendingPathComponent("control")
        var candidates=[URL]()
        if let explicit {candidates.append(explicit)}
        func version(_ name:String?) {
            if let name,name.range(of:#"^[0-9][a-zA-Z0-9.+_-]*$"#,options:.regularExpression) != nil {
                candidates.append(controls.appendingPathComponent(name))
            }
        }
        version(read(controls.appendingPathComponent("active.json"))?["folder"] as? String)
        if let previous=path(preferred),previous.deletingLastPathComponent().path==controls.path {version(previous.lastPathComponent)}
        candidates.append(root.appendingPathComponent("terminal/current"))
        candidates.append(root.appendingPathComponent("control"))
        for apps in [URL(fileURLWithPath:"/Applications"),home.appendingPathComponent("Applications")] {
            candidates.append(apps.appendingPathComponent("Strata.app/Contents/Resources/control"))
        }
        func valid(_ candidate:URL)->URL? {
            let dir=candidate.resolvingSymlinksInPath()
            let py=dir.appendingPathComponent("python/bin/python3"), server=dir.appendingPathComponent("serve/server.py")
            guard dir.path.hasPrefix(candidate.deletingLastPathComponent().path+"/"),
                  !dir.pathComponents.contains(where:{["models","prepared","packs"].contains($0.lowercased())}),
                  (try? dir.resourceValues(forKeys:[.volumeIsLocalKey]).volumeIsLocal)==true,
                  [py,server].allSatisfy({$0.resolvingSymlinksInPath().path.hasPrefix(dir.path+"/") && (regularSize($0) ?? 0)>0}),
                  fm.isExecutableFile(atPath:py.path) else{return nil}
            return dir
        }
        var selected:URL?,best=""
        for candidate in candidates {
            guard let dir=valid(candidate) else{continue}
            let version=dict(dir.appendingPathComponent("BUNDLE.json"))?["version"] as? String ?? ""
            if selected==nil || version.compare(best,options:.numeric) == .orderedDescending {selected=dir;best=version}
        }
        if let selected {return selected}
        // A Control update may have removed both the saved cwd and the active.json target.
        let folders=(try? fm.contentsOfDirectory(atPath:controls.path)) ?? []
        let versions=folders.filter(release).sorted{$0.compare($1,options:.numeric) == .orderedDescending}
        return versions.prefix(64).lazy.compactMap{valid(controls.appendingPathComponent($0))}.first
    }
    private static let shapes=["engine":"","q4-lite":"q4_lite","ling32":"ling32","hy4":"hy4","inkling":"inkling2","nemochonk":"nemochonk"]
    private static func packages(_ component:String,_ store:URL)->Set<String> {
        guard let shape=shapes[component] else{return []}
        let base=store.appendingPathComponent(shape.isEmpty ? "engine":"shapes/"+shape+"/engine")
        let exe=["engine","q4-lite"].contains(component) ? "strata":"strata-"+component
        var found=Set<String>()
        for entry in ((try? fm.contentsOfDirectory(at:base,includingPropertiesForKeys:nil,options:.skipsHiddenFiles)) ?? []).prefix(64) {
            let dir=entry.resolvingSymlinksInPath()
            let file=dir.appendingPathComponent(exe)
            guard dir.path==base.appendingPathComponent(entry.lastPathComponent).path,
                  let meta=read(dir.appendingPathComponent("engine-component.json")),
                  meta["id"] as? String=="strata-"+component,meta["entrypoint"] as? String==exe,
                  meta["backend"] as? String=="metal",meta["platform"] as? String=="macos-arm64",
                  file.resolvingSymlinksInPath().path==file.path,present(file),fm.isExecutableFile(atPath:file.path) else{continue}
            found.insert(dir.path)
        }
        return found
    }

    // A rollback pin takes precedence over newer engine packages kept on disk.
    private static func activePackage(_ installed:Set<String>)->URL? {
        guard let first=installed.first else{return nil}
        let root=URL(fileURLWithPath:first).deletingLastPathComponent().deletingLastPathComponent()
        let pin=(read(root.appendingPathComponent(".updates/state.json"))?["engine"] as? Object)?["pinned"] as? String
        var best:URL?,version=""
        for path in installed.sorted() {
            let dir=URL(fileURLWithPath:path)
            if dir.lastPathComponent==pin {return dir}
            guard let meta=read(dir.appendingPathComponent("engine-component.json")),meta["local"] as? Bool != true else{continue}
            let current=meta["version"] as? String ?? dir.lastPathComponent
            if best==nil || current.compare(version,options:.numeric) == .orderedDescending {best=dir;version=current}
        }
        return best
    }

    // Both native v1 layouts have six sections. Check bounds without reading tensor data.
    private static func native(_ file:URL)->Bool {
        guard let size=regularSize(file),size>=4096,let f=try? FileHandle(forReadingFrom:file) else{return false}
        defer {try? f.close()}
        guard let data=try? f.read(upToCount:416),data.count==416,data.starts(with:"STRATA\0\u{1}".utf8) else{return false}
        return data.withUnsafeBytes { b in
            func valid(_ base:Int,_ page:UInt64)->Bool {
                var ranges=[Range<UInt64>]()
                for i in 0..<6 {
                    let pos=base+64*i
                    guard b.loadUnaligned(fromByteOffset:pos+48,as:UInt32.self)==UInt32(i) else{return false}
                    let offset=b.loadUnaligned(fromByteOffset:pos,as:UInt64.self)
                    let n=b.loadUnaligned(fromByteOffset:pos+8,as:UInt64.self)
                    if n==0 && i>0 {continue}
                    guard n>0,offset>=4096,offset%page==0,offset<=size,n<=UInt64(size)-offset,
                          !ranges.contains(where:{$0.overlaps(offset..<offset+n)}) else{return false}
                    ranges.append(offset..<offset+n)
                }
                return true
            }
            return valid(16,4096) != valid(32,16384)
        }
    }

    // Qwen4 Metal tiers keep routed experts in the original .strata. The converter
    // stores its absolute path in a GGUF string after the vocabulary.
    private static func metalExperts(_ file:URL)->URL? {
        guard let f=try? FileHandle(forReadingFrom:file) else{return nil}
        defer {try? f.close()}
        let key=Data("qwen4exp.strata_experts".utf8)
        guard let b=try? f.read(upToCount:32*1024*1024),let hit=b.range(of:key),
              hit.lowerBound>=8,b.count-hit.upperBound>=12 else{return nil}
        let n=b.withUnsafeBytes { bytes -> UInt64 in
            guard bytes.loadUnaligned(fromByteOffset:hit.lowerBound-8,as:UInt64.self)==key.count,
                  bytes.loadUnaligned(fromByteOffset:hit.upperBound,as:UInt32.self)==8 else{return 0}
            return bytes.loadUnaligned(fromByteOffset:hit.upperBound+4,as:UInt64.self)
        }
        let start=hit.upperBound+12
        guard n>0,n<=4096,n<=b.count-start else{return nil}
        return path(String(data:b[start..<start+Int(n)],encoding:.utf8))
    }

    static func catalog(environment env:[String:String],userHome:URL,folder:String?=nil,target:String?=nil,backend:Backend = .strata)->[String:StrataProfile?] {
        if backend != .strata {return forkCatalog(backend,env,userHome,folder,target)}
        func configured(_ value:String?)->URL? {
            if let value,value.hasPrefix("~/") {return path(userHome.path+value.dropFirst())}
            return path(value)
        }
        let standard=(configured(env["XDG_DATA_HOME"]) ?? userHome.appendingPathComponent(".local/share")).appendingPathComponent("strata")
        let root=configured(env["STRATA_DATA_DIR"]) ?? standard
        let store=configured(env["STRATA_COMPONENTS_DIR"]) ?? standard.appendingPathComponent("components")
        let app=store.deletingLastPathComponent()
        var dirs=[root.appendingPathComponent("install"),app.appendingPathComponent("install")]
        if let install=env["STRATA_INSTALL_DIR"] {dirs=[configured(install)].compactMap{$0}}
        else {
            let cli=configured(env["STRATA_SETTINGS_FILE"]) ??
                (configured(env["XDG_CONFIG_HOME"]) ?? userHome.appendingPathComponent(".config")).appendingPathComponent("strata/settings.json")
            for settings in [cli,app.appendingPathComponent("app-settings.json"),root.appendingPathComponent("app-settings.json")] {
                guard let prefs=read(settings) else{continue}
                if let saved=prefs["installs"] as? [Any] {dirs += saved.prefix(20).compactMap{configured($0 as? String)}}
                if let data=configured(prefs["data_dir"] as? String) {dirs.append(data.appendingPathComponent("install"))}
            }
        }
        let explicit=configured(env["STRATA_CONTROL_DIR"])
        let prefix=path(folder).map{$0.path+"/"},wanted=path(target)?.path
        var result=[String:StrataProfile?](),conflicts=Set<String>(),engines=[String:Set<String>]()
        var seen=Set<String>(),budget=256
        for dir in dirs {
            guard seen.insert(dir.path).inserted,dir.path != "/",Catalog.localItem(dir),
                  let files=fm.enumerator(at:dir,includingPropertiesForKeys:nil,options:[.skipsSubdirectoryDescendants,.skipsHiddenFiles]) else{continue}
            for case let json as URL in files {
                if Task.isCancelled || budget<=0 {return result}
                let base=json.lastPathComponent
                guard base.hasPrefix("strata-"),base.hasSuffix(".json"),!base.hasSuffix(".shared-settings.json") else{continue}
                budget-=1
                guard let cfg=read(json),let source=cfg["args"] as? [String],source.count<=512 else{continue}
                let args=source.flatMap { s in s.hasPrefix("--") ? s.split(separator:"=",maxSplits:1,omittingEmptySubsequences:false).map(String.init):[s] }
                guard let i=args.firstIndex(where:{["--native","--model","--gguf"].contains($0)}),i+1<args.count,
                      let url=path(args[i+1]),["gguf","strata"].contains(url.pathExtension.lowercased()),
                      wanted==nil || wanted==url.path else{continue}
                if let prefix,!url.path.hasPrefix(prefix) {continue}
                let file=url.path
                if result[file]==nil {result.updateValue(nil,forKey:file)}
                guard !conflicts.contains(file),let profile=check(cfg,args,url,store,root,userHome,explicit,&engines,&result) else{continue}
                if let old=result[file] ?? nil,old != profile {
                    conflicts.insert(file)
                    result.updateValue(nil,forKey:file)
                } else {result[file]=profile}
            }
        }
        return result
    }

    private static let contexts=["--max-context","--max-ctx","--ctx","--context"]
    // Metal reads the converted drafter beside its rt directory. On Qwen4 it
    // may still map the experts from a separate source recorded at conversion.
    private static func metalMTP(_ rt:URL,_ result:inout [String:StrataProfile?])->Bool {
        let dir=rt.deletingLastPathComponent()
        let gguf=dir.appendingPathComponent("mtp-q2_0.gguf").resolvingSymlinksInPath()
        let marker=dir.appendingPathComponent("mtp-source.txt")
        if result[gguf.path]==nil {result.updateValue(nil,forKey:gguf.path)}
        guard Catalog.localItem(rt),(try? rt.resourceValues(forKeys:[.isDirectoryKey]).isDirectory)==true,
              present(gguf),Catalog.ggufHeader(gguf) != nil else{return false}
        if !fm.fileExists(atPath:marker.path) {return true}
        guard present(marker),(regularSize(marker) ?? 0)<=4096,
              let source=try? String(contentsOf:marker,encoding:.utf8),
              let original=path(source.trimmingCharacters(in:.whitespacesAndNewlines)),
              original.pathExtension.lowercased()=="strata",present(original),native(original) else{return false}
        if result[original.path]==nil {result.updateValue(nil,forKey:original.path)}
        return true
    }
    // Only the model-level settings and the primary weight describe the main precision.
    private static func profileQuant(_ cfg:Object,_ name:String,_ file:URL)->String? {
        func exact(_ raw:Any?)->String? {
            guard let value=raw as? String,value.count<=40 else{return nil}
            let tag=value.trimmingCharacters(in:.whitespaces)
            if tag.wholeMatch(of:#/(?i)sq-\d+|compact|balanced|ultra/#) != nil {return tag.uppercased()}
            return LocalModel.quantization(tag,exact:true)
        }
        let fields=[(cfg["installer"] as? Object)?["quant"],cfg["quantization_level"],cfg["quant"],
                    (cfg["quantization"] as? Object)?["name"],cfg["quantization"]]
        for value in fields {
            if let tag=exact(value) {return tag}
        }
        if let tier=name.firstMatch(of:#/(?i)(?:^|-)(sq-\d+|compact|balanced|ultra)$/#) {return tier.1.uppercased()}
        if let tag=LocalModel.quantization(name) ?? LocalModel.quantization(file.lastPathComponent) {return tag}
        if let prepared=file.path.firstMatch(of:#/(?i)/prepared/([^/]+)/trunk\d+\.gguf$/#) {return exact(String(prepared.1))}
        return nil
    }

    private static func check(_ cfg:Object,_ source:[String],_ primary:URL,_ store:URL,_ root:URL,_ home:URL,_ explicit:URL?,
                              _ engines:inout [String:Set<String>],_ result:inout [String:StrataProfile?])->StrataProfile? {
        var args=source
        let flags=args.filter{$0.hasPrefix("--")}
        func arg(_ key:String)->String? {
            guard let i=args.firstIndex(of:key),i+1<args.count,!args[i+1].hasPrefix("--") else{return nil}
            return args[i+1]
        }
        var weights:Set<URL>=[primary]
        if let mm=path((cfg["vision"] as? Object)?["mmproj"] as? String),result[mm.path]==nil {result.updateValue(nil,forKey:mm.path)}
        let draft=path(cfg["qwen4_mtp"] as? String)
        let draftReady=draft.map{metalMTP($0,&result)} ?? false
        for key in ["--native-dense-gguf","--ple-gguf","--embd-gguf","--engram","--dmtp5","--spec-pack","--vision","--vision-shard"] {
            guard let raw=arg(key) else{continue}
            guard let part=path(raw) else{return nil}
            weights.insert(part)
            if result[part.path]==nil {result.updateValue(nil,forKey:part.path)}
        }
        // A split model names the first part. The other volumes are not independent GGUF models.
        var volumes=1
        if let range=primary.path.range(of:#"-[0-9]{5}-of-[0-9]{5}\.gguf$"#,options:[.regularExpression,.caseInsensitive]) {
            let suffix=String(primary.path[range])
            guard suffix.hasPrefix("-00001-"),let n=Int(suffix.dropFirst(10).prefix(5)),(1...512).contains(n) else{return nil}
            volumes=n
            for part in 1..<n {
                let file=URL(fileURLWithPath:String(primary.path[..<range.lowerBound])+String(format:"-%05d",part+1)+suffix.dropFirst(6))
                weights.insert(file)
                if result[file.path]==nil {result.updateValue(nil,forKey:file.path)}
            }
        }
        guard let name=cfg["model_name"] as? String,name.range(of:#"^[\w][\w./:+-]{0,255}$"#,options:.regularExpression) != nil,
              let exe=cfg["exe"] as? String,exe.hasPrefix("component:strata-"),
              cfg["backend"]==nil || cfg["backend"] as? String=="metal",
              Set(flags).count==flags.count,flags.filter({["--model","--native","--gguf"].contains($0)}).count==1,
              flags.filter(contexts.contains).count==1,let ctx=contexts.compactMap(arg).first.flatMap(Int.init),ctx>0,ctx<=Int32.max,
              let tokenizer=path(cfg["tokenizer"] as? String),
              ["vocab.json","token_type.json","merges.txt"].allSatisfy({present(tokenizer.appendingPathComponent($0))}) else{return nil}
        let component=String(exe.dropFirst("component:strata-".count))
        guard shapes[component] != nil else{return nil}
        if engines[component]==nil {engines[component]=packages(component,store)}
        guard let installed=engines[component],!installed.isEmpty,let control=runtime(store,root,home,cfg["cwd"] as? String,explicit) else{return nil}
        // Only repair missing profiles shipped under Control/data. Never substitute a model's own profile.
        if let i=args.firstIndex(of:"--expert-profile") {
            guard let profile=path(arg("--expert-profile")) else{return nil}
            if !fm.fileExists(atPath:profile.path) {
                let data=profile.deletingLastPathComponent(),previous=data.deletingLastPathComponent()
                let name=profile.lastPathComponent
                let parent=previous.deletingLastPathComponent()
                guard data.lastPathComponent=="data",["expert-profile.bin","expert-profile-coder.bin","expert-profile-sycl.bin"].contains(name),
                      previous.path==path(cfg["cwd"] as? String)?.path || parent.path==store.appendingPathComponent("control").path ||
                          parent.path==root.appendingPathComponent("terminal").path,
                      previous.lastPathComponent=="control" || (release(previous.lastPathComponent) &&
                          ["control","terminal"].contains(parent.lastPathComponent)) else{return nil}
                let replacement=control.appendingPathComponent("data/"+name)
                guard replacement.resolvingSymlinksInPath().path==replacement.path,present(replacement) else{return nil}
                args[i+1]=replacement.path
            } else if !present(profile) {return nil}
        }

        // Admit only data and inference options written by the Metal setup. No
        // executable paths, hooks, server options or credentials from the profile.
        let allowed:Set<String>=["--native","--model","--gguf","--pack","--native-dense-gguf","--ple-gguf","--embd-gguf",
            "--expert-profile","--expert-cache","--prefill","--mmap-experts","--vram-reserve-mib","--spec","--spec-min-p",
            "--spec-adaptive","--spec-pack","--kv","--kv-resident","--kv-grow","--chunk","--mtp","--dmtp5","--engram",
            "--loop-adapter","--loop-passes","--loop-coda","--vision","--vision-device","--vision-max-pixels","--vision-reader",
            "--draft","--session-reuse","--parallel","--cpu-threads","--draft-tokens","--resident-experts","--ssd-experts",
            "--resident-budget-gib","--rope-scaling","--rope-scale","--ple-io"]
        let hyGGUF=cfg["arch"] as? String=="hy4-flash" && primary.pathExtension.lowercased()=="gguf"
        // Reject stray positional arguments and short options instead of passing them to the engine.
        let switches:Set<String>=["--mmap-experts","--resident-experts","--ssd-experts","--kv-grow","--spec-adaptive"]
        for (i,value) in args.enumerated() where !value.hasPrefix("--") {
            guard i>0,args[i-1].hasPrefix("--"),!switches.contains(args[i-1]),!value.isEmpty,
                  !value.hasPrefix("-") || Int(value) != nil else{return nil}
        }
        guard flags.allSatisfy({(allowed.contains($0) || contexts.contains($0) ||
            (hyGGUF && ["--serve","--prefill-chunk","--vision-shard"].contains($0))) &&
            (arg($0) != nil || $0=="--vision" || switches.contains($0) ||
                (hyGGUF && ["--serve","--mtp"].contains($0)))}),
              args.allSatisfy({$0.rangeOfCharacter(from:.controlCharacters)==nil && (!$0.hasPrefix("--") || !$0.contains(" "))}) else{return nil}
        if let dense=arg("--native-dense-gguf"),path(dense) != primary {return nil}
        if hyGGUF {
            // HY4.1 GGUF is optional even on Metal. Match Control's hy4_flash.py
            // capability checks without starting the engine during discovery.
            guard ["engine","hy4"].contains(component),primary.lastPathComponent.hasSuffix("-00001-of-00002.gguf"),
                  flags.contains("--serve"),arg("--serve")==nil,arg("--mtp")==nil,
                  let chunk=arg("--prefill-chunk").flatMap(Int.init),chunk>0,
                  let pack=path(arg("--pack")),pack.appendingPathComponent("tokenizer").path==tokenizer.path,
                  ["index.txt","dense.bin","native_experts.txt","engram_token_map.bin","tokenizer/tokenizer.json",
                   "tokenizer/chat_template.jinja"].allSatisfy({present(pack.appendingPathComponent($0))}) else{return nil}
            if let draft=arg("--draft-tokens") {
                guard flags.contains("--mtp"),let n=Int(draft),(0...7).contains(n) else{return nil}
            }
            guard let dir=activePackage(installed) else{return nil}
            let exe=dir.appendingPathComponent(component=="engine" ? "strata":"strata-hy4")
            guard let image=try? Data(contentsOf:exe,options:.alwaysMapped) else{return nil}
            let images=image.range(of:Data("hy4-flash requires a hy_v4_flash mmproj GGUF".utf8)) != nil
            guard images || (!flags.contains("--vision-shard") && image.range(of:Data("HY4_FLASH_EXPERT_HOST mode=".utf8)) != nil) else{return nil}
        } else if component=="q4-lite" || component=="engine" {
            // The four-volume Flash-Next layout locates its PLE table from the first shard.
            let ple=path(arg("--ple-gguf"))
            guard primary.pathExtension.lowercased()=="gguf",
                  ple?.pathExtension.lowercased()=="gguf" || (component=="engine" && volumes==4 && ple==nil),
                  let pack=path(arg("--pack")),present(pack.appendingPathComponent("native_experts.txt")),
                  arg("--expert-profile") != nil else{return nil}
            if component=="q4-lite" {
                guard arg("--native-dense-gguf") != nil,ple != primary else{return nil}
                if name.range(of:#"-(compact|balanced|ultra)$"#,options:[.regularExpression,.caseInsensitive]) != nil {
                    guard let file=metalExperts(primary),file.pathExtension.lowercased()=="strata" else{return nil}
                    if result[file.path]==nil {result.updateValue(nil,forKey:file.path)}
                    weights.insert(file)
                }
            }
        }
        if component=="hy4",primary.pathExtension.lowercased()=="strata",arg("--engram")==nil {return nil}
        if let loop=arg("--loop-adapter"),path(loop).map(present) != true {return nil}
        if let raw=arg("--mtp") {
            guard let mtp=path(raw),present(mtp) || metalMTP(mtp,&result) ||
                (component=="engine" && ["dense.bin","experts.bin"].allSatisfy({present(mtp.appendingPathComponent($0))})) else{return nil}
        }
        var size:Int64=0,quant=profileQuant(cfg,name,primary)
        var levels=Catalog.reasoningLevels(cfg)
        var defaultLevel=Catalog.defaultReasoningLevel(cfg,levels:levels)
        for weight in weights {
            guard present(weight),let bytes=regularSize(weight),bytes<=Int64.max-size else{return nil}
            switch weight.pathExtension.lowercased() {
            case "gguf":
                guard let header=Catalog.ggufHeader(weight,size:bytes,total:weight==primary ? volumes:1) else{return nil}
                if weight==primary,quant==nil || levels==nil {
                    var metadata=LocalModel(backend:.gguf,name:name)
                    if Catalog.readGGUF(header,size:bytes,into:&metadata,total:volumes) {
                        quant=quant ?? metadata.notes.first
                        if levels==nil {
                            levels=metadata.reasoningLevels
                            defaultLevel=Catalog.defaultReasoningLevel(cfg,levels:levels) ?? metadata.defaultReasoningLevel
                        }
                    }
                }
            case "strata":guard native(weight) else{return nil}
            default:return nil
            }
            size+=bytes
        }
        var safe:Object=["exe":exe,"model_name":name,"tokenizer":tokenizer.path,"cwd":control.path,"backend":"metal"]
        if hyGGUF {
            safe["kv"]="fp16"
            safe["mtp"]=flags.contains("--mtp")
            safe["parallel"]=1
            safe["split_engine"]="off"
        }
        if component=="q4-lite" {
            let mode=cfg["qwen4_mtp_mode"] as? String ?? "auto"
            if mode=="on" && !draftReady {return nil}
            if draftReady,let draft,["on","auto"].contains(mode) {
                safe["qwen4_mtp"]=draft.path
                safe["qwen4_mtp_mode"]=mode
                if let n=cfg["qwen4_mtp_spec"] as? Int,(1...8).contains(n) {safe["qwen4_mtp_spec"]=n}
            }
        }
        for key in ["arch","family","reasoning_effort","thinking","drafting"] {
            if let value=cfg[key] as? String,value.range(of:#"^[\w.-]{1,96}$"#,options:.regularExpression) != nil {safe[key]=value}
        }
        if let values=cfg["env"] as? [String:String] {
            let tuned=values.filter{["STRATA_METAL_STREAM","STRATA_HC_Q8","STRATA_PREFILL_CPU_SHARE","STRATA_SPEC_COST"].contains($0.key) && ["0","1"].contains($0.value)}
            if !tuned.isEmpty {safe["env"]=tuned}
        }
        var vision=arg("--vision") != nil || arg("--vision-shard") != nil
        if let v=cfg["vision"] as? Object,let reader=path(v["exe"] as? String),reader.lastPathComponent=="strata-vision",
           installed.contains(reader.deletingLastPathComponent().path),fm.isExecutableFile(atPath:reader.path),
           path(v["model"] as? String)==primary,let mm=path(v["mmproj"] as? String),mm != primary,present(mm),Catalog.ggufHeader(mm) != nil {
            safe["vision"]=["exe":reader.path,"mmproj":mm.path,"model":primary.path,"gpu":v["gpu"] as? Bool ?? true] as Object
            vision=true
        }
        safe["args"]=vision ? args:args.filter{$0 != "--vision"}
        guard let data=try? JSONSerialization.data(withJSONObject:safe,options:.sortedKeys) else{return nil}
        let mtp=safe["qwen4_mtp"] != nil || arg("--mtp") != nil ||
            (safe["mtp"] as? Bool==true && arg("--draft-tokens").flatMap(Int.init) != 0)
        return StrataProfile(name:name,file:primary.path,size:size,maxContext:ctx,quant:quant,vision:vision,port:cfg["port"] as? Int,
                             control:control,store:store,config:data,detectedTags:draftTags(mtp:mtp),
                             reasoningLevels:levels,defaultReasoningLevel:defaultLevel)
    }

    // Both upstream checkouts use serve.server with a local Metal engine. Only
    // accept executables at the installation's own build paths, never a model folder.
    private static func visitForkConfigs(_ backend:Backend,_ env:[String:String],_ userHome:URL,
                                         _ visit:(Object,URL,URL)->Bool)->Bool {
        guard backend == .polyStrata || backend == .projectMaya else{return false}
        let poly=backend == .polyStrata
        let name=poly ? "PolyStrata":"project-maya"
        let location=env[poly ? "POLYSTRATA_HOME":"PROJECT_MAYA_HOME"]
        let roots=location.map{[$0]} ?? ["","Developer/","Documents/GitHub/",".local/share/"].flatMap{dir in
            [name,name+"-main"].map{userHome.appendingPathComponent(dir+$0).path}
        }
        var seen=Set<String>(),budget=256
        for root in roots {
            guard let dir=path(root),dir.path != "/",Catalog.localItem(dir),
                  !dir.pathComponents.contains(where:{["downloads","models","snapshots","blobs","下载","模型"].contains($0.lowercased())}) else{continue}
            let base=poly && dir.lastPathComponent=="terminal" ? dir.deletingLastPathComponent():dir
            let control=poly ? base.appendingPathComponent("terminal"):base
            let server=control.appendingPathComponent("serve/server.py")
            let python=control.appendingPathComponent(".venv/bin/python")
            guard seen.insert(control.path).inserted,server.resolvingSymlinksInPath().path==server.path,present(server),
                  present(python),fm.isExecutableFile(atPath:python.path),
                  let files=fm.enumerator(at:control,includingPropertiesForKeys:nil,options:[.skipsSubdirectoryDescendants,.skipsHiddenFiles]) else{continue}
            for case let file as URL in files {
                if Task.isCancelled || budget==0 {return false}
                let leaf=file.lastPathComponent
                guard leaf.hasPrefix(poly ? "strata-":"maya-"),leaf.hasSuffix(".json"),!leaf.hasSuffix(".shared-settings.json") else{continue}
                budget-=1
                guard file.resolvingSymlinksInPath().path==control.appendingPathComponent(leaf).path,let cfg=read(file) else{continue}
                if !visit(cfg,control,base) {return false}
            }
        }
        return true
    }

    // Read only for a confirmed listener. Neither the key nor the source config belongs in a profile.
    static func configuredKey(_ backend:Backend,port:Int,environment env:[String:String],userHome:URL)->String? {
        guard (1024...65535).contains(port) else{return nil}
        var result:String?
        let complete=visitForkConfigs(backend,env,userHome) {cfg,_,_ in
            let configured=cfg["port"] ?? 8080
            guard (configured as? Int)==port || (configured as? String)==String(port),
                  let host=(cfg["host"] ?? "127.0.0.1") as? String,
                  ["localhost","127.0.0.1","0.0.0.0","::"].contains(host.lowercased()) else{return true}
            let raw=cfg["api_key"]
            let first=(raw as? [String])?.first ?? (raw as? String).map{String($0.prefix{$0 != ","})}
            guard let first,first.utf8.count<=4096,first.utf8.allSatisfy({(32...126).contains($0)}) else{return false}
            let key=first.trimmingCharacters(in:.whitespaces)
            guard !key.isEmpty,backend != .polyStrata || key.lowercased() != "none",
                  result==nil || result==key else{return false}
            result=key
            return true
        }
        return complete ? result:nil
    }

    private static func forkCatalog(_ backend:Backend,_ env:[String:String],_ userHome:URL,
                                    _ folder:String?,_ target:String?)->[String:StrataProfile?] {
        #if arch(arm64)
        let poly=backend == .polyStrata
        let prefix=path(folder).map{$0.path+"/"},wanted=path(target)?.path
        var result=[String:StrataProfile?]()
        _=visitForkConfigs(backend,env,userHome) {cfg,control,base in
            guard cfg["backend"] as? String=="metal",let args=cfg["args"] as? [String],args.count<=180,
                  let i=args.firstIndex(where:{poly ? ["--model","--native"].contains($0):$0=="--gguf"}),
                  i+1<args.count,let primary=path(args[i+1]),wanted==nil || primary.path==wanted,
                  prefix.map({primary.path.hasPrefix($0)}) ?? true,
                  let profile=forkProfile(backend,cfg,args,primary,control,base,&result) else{return true}
            // Conflicting profiles for one engine and file cannot be chosen safely.
            if let prior=result[profile.file],prior != profile {result.updateValue(nil,forKey:profile.file)}
            else {result[profile.file]=profile}
            return true
        }
        return result
        #else
        return [:]
        #endif
    }

    private static func forkProfile(_ backend:Backend,_ cfg:Object,_ source:[String],_ primary:URL,
                                    _ control:URL,_ base:URL,_ reserved:inout [String:StrataProfile?])->StrataProfile? {
        let poly=backend == .polyStrata
        let cwd=poly ? base.appendingPathComponent("engine"):base
        let programs=poly ? ["strata-poly":"--model","strata-q36":"--native","strata":"--native"]:
            ["maya-metal":"--gguf","maya-metal-mm3":"--gguf"]
        guard let exe=path(cfg["exe"] as? String),let flag=programs[exe.lastPathComponent],
              exe.path==cwd.appendingPathComponent("build-metal/"+exe.lastPathComponent).path,
              present(exe),fm.isExecutableFile(atPath:exe.path),
              let name=cfg["model_name"] as? String,name.range(of:#"^[\w][\w./:+-]{0,255}$"#,options:.regularExpression) != nil,
              let tokenizer=path(cfg["tokenizer"] as? String),
              ["vocab.json","token_type.json","merges.txt"].allSatisfy({present(tokenizer.appendingPathComponent($0))}),
              primary.pathExtension.lowercased()=="gguf",let gguf=Catalog.inspectedGGUF(.init(backend:.gguf,name:name,path:primary.path)) else{return nil}
        let switches:Set<String>=["--mmap-experts","--no-draft","--metal-optimize","--no-metal-optimize","--kv-whole",
            "--basinkv","--basinkv-paged","--ple-direct","--ple-mmap","--tail-renorm","--no-tail-renorm","--kv-sparse","--prefill-prefetch"]
        let values:Set<String>=["--max-context","--expert-cache","--prefill","--spec","--spec-min-p","--suffix-draft",
            "--threads","--parallel","--conversation-cache-mib","--conversation-cache-min-free-mib","--vram-reserve-mib",
            "--kv","--kv-resident","--window","--tail-skip","--pool-workers","--expert-vram","--batch-mtp",
            "--basinkv-index","--basinkv-kv-quant","--basinkv-hot-quant","--basinkv-pool-mib","--metal-memory","--snap-dtype",
            "--defer-rank","--shared-prefix-mib","--attn-requant","--dense-requant","--cache-bias","--cache-bias-from-rank",
            "--consensus-bias","--prefill-cache-bias","--prefill-cache-bias-max","--skip-weight","--prompt-batch"]
        var args=[String](),seen=Set<String>(),i=0,context:Int?
        var companions=[String]()
        var hasMTP=false,hasDFlash=false
        while i<source.count {
            let option=source[i]
            guard seen.insert(option).inserted else{return nil}
            i+=1
            if switches.contains(option) {args.append(option);continue}
            guard i<source.count else{return nil}
            let value=source[i]
            i+=1
            if values.contains(option) || (option=="--mtp" && exe.lastPathComponent=="strata-q36") {
                guard value.range(of:#"^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$"#,options:.regularExpression) != nil else{return nil}
                if option=="--max-context" {context=Int(value)}
                if option=="--mtp" {hasMTP=(Int(value) ?? 0)>0 || ["true","on"].contains(value.lowercased())}
                args += [option,value]
                continue
            }
            guard let file=path(value) else{return nil}
            switch option {
            case flag,"--native-dense-gguf":
                guard file==primary else{return nil}
            case "--pack":
                guard file.appendingPathComponent("tokenizer").path==tokenizer.path,present(file.appendingPathComponent("native_experts.txt")) else{return nil}
            case "--mtp":
                guard metalMTP(file,&reserved) || ["dense.bin","experts.bin"].allSatisfy({present(file.appendingPathComponent($0))}) else{return nil}
                hasMTP=true
            case "--ple-gguf","--draft-model","--dflash":
                guard present(file),["gguf","safetensors"].contains(file.pathExtension.lowercased()) else{return nil}
                if option=="--dflash",file != primary {hasDFlash=true}
                if file.pathExtension.lowercased()=="gguf",file != primary {
                    guard Catalog.ggufHeader(file) != nil else{return nil}
                    companions.append(file.path)
                }
            case "--expert-profile","--expert-profile-save":
                guard ["txt","bin"].contains(file.pathExtension.lowercased()) else{return nil}
            case "--shared-prefix-dir":
                continue // Do not use another server's writable prompt cache.
            default:return nil
            }
            args += [option,file.path]
        }
        guard seen.contains(flag),let ctx=context,ctx>0,ctx<=Int32.max,
              exe.lastPathComponent != "strata" || (seen.contains("--pack") && seen.contains("--ple-gguf")) else{return nil}
        var safe:Object=["exe":exe.path,"cwd":cwd.path,"args":args,"backend":"metal","model_name":name,
                         "tokenizer":tokenizer.path,"parallel":1,"web_ui":false,"model_management":false]
        for key in ["arch","family","reasoning_effort","drafting"] {
            if let text=cfg[key] as? String,text.range(of:#"^[\w.-]{1,96}$"#,options:.regularExpression) != nil {safe[key]=text}
        }
        if let mtp=cfg["mtp"] as? Bool {safe["mtp"]=mtp}
        if poly,let mode=(cfg["env"] as? Object)?["STRATA_METAL_STREAM"] as? String,["0","1"].contains(mode) {
            safe["env"]=["STRATA_METAL_STREAM":mode]
        }
        if poly,let vision=cfg["vision"] as? Object,let reader=path(vision["exe"] as? String),
           reader.path==cwd.appendingPathComponent("build-vision/bin/strata-vision").path,fm.isExecutableFile(atPath:reader.path),
           path(vision["model"] as? String)==primary,let mm=path(vision["mmproj"] as? String),mm != primary,present(mm),Catalog.ggufHeader(mm) != nil {
            safe["vision"]=["exe":reader.path,"model":primary.path,"mmproj":mm.path,"gpu":vision["gpu"] as? Bool ?? true] as Object
            companions.append(mm.path)
        }
        guard let data=try? JSONSerialization.data(withJSONObject:safe,options:.sortedKeys) else{return nil}
        for part in companions where reserved[part]==nil {reserved.updateValue(nil,forKey:part)}
        let quant=profileQuant(cfg,name,primary)
        let tags=seen.contains("--no-draft") ? nil:draftTags(mtp:hasMTP && safe["mtp"] as? Bool != false,dflash:hasDFlash)
        let levels=Catalog.reasoningLevels(cfg) ?? gguf.reasoningLevels
        let fallback=gguf.defaultReasoningLevel.flatMap {levels?.contains($0)==true ? $0:nil}
        return StrataProfile(name:name,file:primary.path,size:gguf.size,maxContext:min(ctx,gguf.maxContext ?? ctx),
            quant:quant ?? gguf.notes.first,vision:safe["vision"] != nil,port:cfg["port"] as? Int,control:control,store:base,config:data,
            backend:backend,detectedTags:tags,reasoningLevels:levels,
            defaultReasoningLevel:Catalog.defaultReasoningLevel(cfg,levels:levels) ?? fallback)
    }

    func prepare(port:Int,context:Int,directory:URL,apiKey:String,environment:[String:String]) throws ->
        (executable:URL,cwd:URL,args:[String],environment:[String:String]) {
        guard (1024...65535).contains(port),context>0,!apiKey.isEmpty,
              var copy=try JSONSerialization.jsonObject(with:config) as? Object,var args=copy["args"] as? [String],
              let i=args.firstIndex(where:Self.contexts.contains) else{throw Issue("请刷新 Strata 模型列表")}
        let limit=min(context,maxContext)
        args[i+1]=String(limit)
        if let j=args.firstIndex(of:"--kv-resident"),let n=Int(args[j+1]),n>limit {args[j+1]=String(limit)}
        if backend != .strata {
            for flag in ["--expert-profile","--expert-profile-save"] {
                guard let i=args.firstIndex(of:flag) else{continue}
                let original=URL(fileURLWithPath:args[i+1])
                let dest=directory.appendingPathComponent(String(flag.dropFirst(2))+"."+original.pathExtension)
                if Self.present(original),let bytes=regularSize(original),bytes<=64*1024*1024 {
                    try fm.copyItem(at:original,to:dest)
                }
                args[i+1]=dest.path
            }
        }
        copy["args"]=args
        copy["port"]=port
        let file=directory.appendingPathComponent("model.json")
        try JSONSerialization.data(withJSONObject:copy).write(to:file,options:.withoutOverwriting)
        try fm.setAttributes([.posixPermissions:0o600],ofItemAtPath:file.path)
        var env=environment.filter { key,_ in
            !key.hasPrefix("STRATA_") && !key.hasPrefix("PYTHON") && !key.hasPrefix("DYLD_") && key != "VIRTUAL_ENV"
        }
        let owner=(0..<32).map{_ in String(format:"%02x",UInt8.random(in:0...255))}.joined()
        if backend != .strata {
            env=env.filter{key,_ in !["MAYA_","POLYSTRATA_","HF_TOKEN","HUGGING_FACE_HUB_TOKEN"].contains(where:key.hasPrefix)}
            env["HF_HUB_OFFLINE"]="1"
            env["TRANSFORMERS_OFFLINE"]="1"
            env["NO_PROXY"]="*"
            let maya=backend == .projectMaya
            let common=["-E","-s","-B","-m","serve.server","--engine",maya ? "maya":"strata","--config",file.path,
                        "--host","127.0.0.1","--port",String(port),"--idle-unload","0"]
            if maya {
                env["MAYA_API_KEY"]=apiKey
                env["MAYA_MODEL_MANAGEMENT"]="0"
                env["MAYA_WEB_UI"]="0"
                env["MAYA_ENGINE_WRAP_S"]="3"
            } else {
                env["STRATA_API_KEY"]=apiKey
                env["STRATA_NO_ACQUIRE"]="1"
                env["STRATA_OWNER_ATTEST_KEY"]=owner
            }
            return (control.appendingPathComponent(".venv/bin/python"),control,
                    common+(maya ? ["--parent-pipe"]:["--offline","--owner-fd","0","--shutdown-timeout","3"]),env)
        }
        env.merge(["STRATA_COMPONENTS_DIR":store.path,"STRATA_CONTROL_DIR":control.path,"STRATA_NO_ACQUIRE":"1",
                   "STRATA_API_KEY":apiKey,"STRATA_OWNER_ATTEST_KEY":owner,"PYTHONNOUSERSITE":"1","PYTHONUTF8":"1",
                   "PYTHONDONTWRITEBYTECODE":"1","NO_PROXY":"*","HF_HUB_OFFLINE":"1"]){_,new in new}
        return (control.appendingPathComponent("python/bin/python3"),control,
                ["-m","serve.server","--engine","strata","--config",file.path,"--host","127.0.0.1","--port",String(port),
                 "--offline","--owner-fd","0","--shutdown-timeout","3"],env)
    }
}
