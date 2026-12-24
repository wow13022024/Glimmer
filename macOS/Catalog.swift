import Foundation
import CryptoKit
import CoreServices
typealias Object = [String:Any]
let home = FileManager.default.homeDirectoryForCurrentUser
let fm = FileManager.default
func dict(_ file:URL)->Object? {
    guard let size=try? file.resourceValues(forKeys:[.fileSizeKey]).fileSize,size<=32*1024*1024,
          let data=try? Data(contentsOf:file),let obj=try? JSONSerialization.jsonObject(with:data) else{return nil}
    return obj as? Object
}
enum Backend:String,Codable {case ollama="Ollama", external="Ollama 服务", gguf="GGUF", mlx="MLX", studio="LM Studio"}
struct LocalModel:Identifiable,Equatable,Codable {
    let backend:Backend
    let name:String
    var path:String=""
    var notes:[String]=[]
    var size:Int64=0
    var maxContext:Int?
    var diskUsageID:String?
    var capabilities:[String]?
    // Keep the original disk identity when discovery replaces a model with its live service.
    var usageID:String {diskUsageID ?? Data(SHA256.hash(data:Data(id.utf8))).base64EncodedString()}
    // Preferences use K units. Division by 1024 also preserves a non-round token limit exactly.
    var contexts:[Double] {
        let limit=Double(maxContext ?? 65536)/1024
        var values=[Double](), k=8.0
        while k<limit {values.append(k);k*=2}
        return values+[limit]
    }
    var id:String {backend.rawValue+"|"+path+"|"+name}
    var title:String {
        if name=="qwen4:35b-a3b-dflash2-nvfp4" {return "Qwen4  35B-A3B"}
        return name.hasSuffix(":latest") ? String(name.dropLast(7)) : name
    }
    var badges:[String] {
        let mlx = (backend == .ollama || backend == .external) && name=="qwen4:35b-a3b-dflash2-nvfp4"
        var labels=[mlx ? "MLX":backend.rawValue]
        func add(_ value:String) {
            if !labels.contains(value) {labels.append(value)}
        }
        let lower=name.lowercased()
        if lower.contains("nvfp4") {add("NVFP4")}
        else if !notes.isEmpty {for note in notes {add(note)}}
        else if let match=lower.range(of:#"\b(?:i?q[2-8](?:_[a-z0-9]+)*|[2-8]bit|mxfp[48]|bf16|fp16)\b"#,options:.regularExpression) {
            add(lower[match].uppercased().replacingOccurrences(of:"BIT",with:"bit"))
        }
        if lower.contains("dflash2") || notes.contains("DFlash2") {add("DFlash2")}
        return labels
    }
    mutating func readMetadata(_ info:Object) {
        if let values=Catalog.features(info) {capabilities=values}
        let details=info["details"] as? Object
        let quant=info["quantization"] as? Object
        if let value=(details?["quantization_level"] ?? info["file_type"] ?? quant?["name"]) as? String,
           !value.isEmpty, value.lowercased() != "unknown",value.count<=24 {
            notes=[value.uppercased()]
        }
        if let draft=info["draft"] as? Object, draft["architecture"] as? String=="DFlash2DraftModel",
           !notes.contains("DFlash2") {notes.append("DFlash2")}
    }
    var menuTitle:String {name+"   ·   "+backend.rawValue}
}
enum Catalog {
    static func features(_ info:Object)->[String]? {
        var flags=Set<String>()
        if let list=info["capabilities"] as? [String], !list.isEmpty {
            flags=Set(list.map{$0.lowercased()})
        } else {
            let caps=info["capabilities"] as? Object ?? [:]
            if info["type"] as? String=="llm" || (info["model_type"] as? String)?.isEmpty==false {flags.insert("completion")}
            if caps["vision"] as? Bool == true || (info["vision_config"] is Object && info["language_model_only"] as? Bool != true) {flags.insert("vision")}
            if caps["trained_for_tool_use"] as? Bool == true {flags.insert("tools")}
            if caps["reasoning"] is Object {flags.insert("thinking")}
            if info["audio_config"] is Object {flags.insert("audio")}
            for (name,value) in caps where value as? Bool == true && name != "trained_for_tool_use" {flags.insert(name)}
            if let template=info["chat_template"] as? String,!template.isEmpty {
                flags.insert("completion")
                if template.contains("tools") && template.contains("tool_calls") {flags.insert("tools")}
                if template.contains("enable_thinking") {flags.insert("thinking")}
            }
        }
        guard !flags.isEmpty else{return nil}
        let names=[("completion","文本"),("vision","视觉"),("tools","工具"),("thinking","思考"),
                   ("reasoning","思考"),("audio","音频"),("video","视频"),("insert","补全"),("embedding","嵌入")]
        var labels=[String]()
        for (key,label) in names where flags.remove(key) != nil && !labels.contains(label) {labels.append(label)}
        for flag in flags.sorted() where flag.range(of:#"^[a-z][a-z0-9_-]{0,31}$"#,options:.regularExpression) != nil {
            labels.append(flag)
        }
        return labels.isEmpty ? nil:labels
    }

    static func contextLimit(_ info:Object?)->Int? {
        guard let info else{return nil}
        let text=info["text_config"] as? Object
        let arch=info["general.architecture"] as? String
        let key=arch.map{$0+".context_length"} ?? info.keys.first{$0.hasSuffix(".context_length") && $0.split(separator:".").count==2}
        for value in [key.flatMap{info[$0]},text?["max_position_embeddings"],
                      text?["max_seq_len"],info["max_position_embeddings"],info["max_seq_len"],
                      info["max_context_length"],info["context_length"]] {
            if let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
               let count=Int(exactly:n),count>0,count<=Int32.max {return count}
        }
        return nil
    }
    // Read a bounded prefix only. Skip metadata by GGUF type, never search arbitrary tokenizer strings.
    private static func readGGUF(_ data:Data,into model:inout LocalModel) {
        data.withUnsafeBytes { bytes -> Void in
            var offset=4
            func read<T:FixedWidthInteger>(_ type:T.Type)->T? {
                let width=MemoryLayout<T>.size
                guard offset<=bytes.count-width else{return nil}
                defer {offset+=width}
                return T(littleEndian:bytes.loadUnaligned(fromByteOffset:offset,as:type))
            }
            func string()->String? {
                guard let n=read(UInt64.self),n<=bytes.count-offset else{return nil}
                defer {offset+=Int(n)}
                return String(decoding:bytes[offset..<offset+Int(n)],as:UTF8.self)
            }
            guard let version=read(UInt32.self),version==2 || version==3,
                  read(UInt64.self) != nil,let count=read(UInt64.self) else{return}
            let widths=[1,1,2,2,4,4,4,1,0,0,8,8,8]
            var contextKey:String?
            for _ in 0..<count {
                guard let key=string(),var type=read(UInt32.self) else{return}
                if key=="general.architecture",type==8 {contextKey=string().map{$0+".context_length"};continue}
                if key.hasSuffix(".context_length"),key.split(separator:".").count==2,
                   contextKey==nil || key==contextKey,[4,5,10,11].contains(type) {
                    let n=type<10 ? read(UInt32.self).map(UInt64.init):read(UInt64.self)
                    guard let n,n>0,n<=Int32.max else{return}
                    model.maxContext=Int(n)
                    if model.capabilities != nil {return}
                    continue
                }
                if key=="tokenizer.chat_template",type==8 {
                    guard let template=string() else{return}
                    if model.capabilities==nil {model.readMetadata(["chat_template":template])}
                    if model.maxContext != nil {return}
                    continue
                }
                var length:UInt64=1
                if type==9 {
                    guard let element=read(UInt32.self),let n=read(UInt64.self) else{return}
                    type=element;length=n
                }
                guard type<widths.count,type != 9 else{return}
                if type==8 {
                    for _ in 0..<length {
                        guard let n=read(UInt64.self),n<=bytes.count-offset else{return}
                        offset+=Int(n)
                    }
                }else{
                    let width=widths[Int(type)]
                    guard length<=(bytes.count-offset)/width else{return}
                    offset+=Int(length)*width
                }
            }
        }
    }
    private static func ggufHeader(_ url:URL)->Data? {
        guard let f=try? FileHandle(forReadingFrom:url) else{return nil}
        defer {try? f.close()}
        guard let data=try? f.read(upToCount:1024*1024),data.starts(with:"GGUF".utf8) else{return nil}
        return data
    }
    private static func isLocal(_ name:String,_ info:Object)->Bool {
        guard info["remote_host"]==nil,info["remote_model"]==nil,!name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty else{return false}
        let tag=name.lowercased()
        return !tag.hasSuffix("-cloud") && !tag.hasSuffix(":cloud") && !tag.contains(":cloud-")
    }
    static var mlxServer:String? {
        let bins=["/opt/homebrew/bin","/usr/local/bin",home.path+"/.local/bin",home.path+"/.lmstudio/bin"] + (ProcessInfo.processInfo.environment["PATH"] ?? "").components(separatedBy:":")
        return bins.filter{$0.hasPrefix("/")}.map{$0+"/mlx_lm.server"}.first(where:fm.isExecutableFile(atPath:))
    }
    // Spotlight searches already indexed local volumes only. Never recurse into arbitrary result parents.
    private static func indexedFiles(_ inspect:(URL)->Void) {
        let filter = #"(kMDItemFSName == "*.gguf"cd || kMDItemFSName == "*.safetensors"cd)"#
        guard let query=MDQueryCreate(nil,filter as CFString,nil,nil) else{return}
        MDQuerySetSearchScope(query,[kMDQueryScopeComputerIndexed!] as CFArray,0)
        guard MDQueryExecute(query,CFOptionFlags(kMDQuerySynchronous.rawValue)) else{return}
        for i in 0..<MDQueryGetResultCount(query) {
            guard let value=MDQueryGetAttributeValueOfResultAtIndex(query,kMDItemPath,i) else{continue}
            let path=Unmanaged<CFString>.fromOpaque(value).takeUnretainedValue() as String
            guard !path.contains("/.Trash"),!path.contains(".app/"),!path.contains("/Library/CloudStorage/"),
                  !path.contains("/Library/Mobile Documents/"),!path.hasPrefix("/System/") else{continue}
            let url=URL(fileURLWithPath:path)
            guard let info=try? url.resourceValues(forKeys:[.isRegularFileKey,.isUbiquitousItemKey,.volumeIsLocalKey]),
                  info.isRegularFile==true,info.isUbiquitousItem != true,info.volumeIsLocal==true else{continue}
            inspect(url.pathExtension.lowercased()=="gguf" ? url:url.deletingLastPathComponent().appendingPathComponent("config.json"))
        }
    }
    static func files(_ custom:[String],defaults:Bool=true)->[LocalModel] {
        var found=[LocalModel](), seen=Set<String>()
        func add(_ m:LocalModel){if seen.insert(m.id).inserted{found.append(m)}}
        func ollama(_ root:URL){
            func blob(_ layer:Object?)->URL? {
                guard let digest=layer?["digest"] as? String,
                      digest.range(of:"^sha256:[0-9a-fA-F]{64}$",options:.regularExpression) != nil else{return nil}
                return root.appendingPathComponent("blobs/"+digest.replacingOccurrences(of:":",with:"-"))
            }
            for folder in ["manifests-v2","manifests"] {
                let base=root.appendingPathComponent(folder)
                guard let e=fm.enumerator(at:base,includingPropertiesForKeys:[.isRegularFileKey],options:[.skipsHiddenFiles]) else{continue}
                manifestLoop: for case let url as URL in e {
                    // A directory enumerator can canonicalize the root (e.g. /var to /private/var).
                    let parts=Array(url.pathComponents.suffix(e.level))
                    guard parts.count>=4,let manifest=dict(url),let layers=manifest["layers"] as? [Object], !layers.isEmpty else{continue}
                    let config=manifest["config"] as? Object
                    let info=blob(config).flatMap(dict) ?? [:]
                    if let caps=info["capabilities"] as? [String],!caps.isEmpty,!caps.contains("completion") {continue}
                    var prefix=Array(parts.dropLast(2))
                    if ["registry.ollama.ai","registry.ollama.com","ollama.com"].contains(parts[0]){
                        prefix.removeFirst()
                        if prefix==["library"] {prefix=[]}
                    }
                    let tag=(prefix+[parts[parts.count-2]]).joined(separator:"/")+":"+parts.last!
                    guard isLocal(tag,info) else{continue}
                    // Ollama includes the configuration blob in the size returned by /api/tags.
                    var bytes=config?["size"] as? Int64 ?? 0
                    guard bytes>=0 else{continue}
                    for layer in layers {
                        let size=layer["size"] as? Int64 ?? 0
                        guard size>=0,size<=Int64.max-bytes else{continue manifestLoop}
                        bytes+=size
                    }
                    // DFlash models have a separate draft/config.json with a different limit.
                    let main=layers.first{$0["name"] as? String=="config.json"}
                    let primary=blob(main).flatMap(dict)
                    var m=LocalModel(backend:.ollama,name:tag,path:root.path,size:bytes,maxContext:contextLimit(primary) ?? contextLimit(info))
                    if let primary {m.readMetadata(primary)}
                    m.readMetadata(info)
                    if m.maxContext==nil,let url=blob(layers.first{$0["mediaType"] as? String=="application/vnd.ollama.image.model"}),
                       let header=ggufHeader(url) {readGGUF(header,into:&m)}
                    add(m)
                }
            }
        }
        var visited=Set<String>()
        func inspect(_ u:URL){
            guard visited.insert(u.path).inserted else{return}
            if u.pathExtension.lowercased()=="gguf" {
                let name=u.deletingPathExtension().lastPathComponent
                guard !name.lowercased().contains("mmproj"),!name.lowercased().contains("dflash2-draft"),
                      name.range(of:#"-\d{5}-of-\d{5}$"#,options:.regularExpression)==nil || name.contains("-00001-of-"),
                      let header=ggufHeader(u) else{return}
                let size=name.contains("-00001-of-") ? 0 : ((try? fm.attributesOfItem(atPath:u.path)[.size] as? Int64) ?? 0)
                var model=LocalModel(backend:.gguf,name:name,path:u.path,size:size)
                readGGUF(header,into:&model)
                add(model)
            } else if u.lastPathComponent=="config.json" {
                let dir=u.deletingLastPathComponent()
                let repo=dir.deletingLastPathComponent().lastPathComponent=="snapshots" ? dir.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent : dir.lastPathComponent
                guard let info=dict(u),info["model_type"] != nil,
                      let files=try? fm.contentsOfDirectory(atPath:dir.path),files.contains(where:{$0.hasSuffix(".safetensors")}),
                      files.contains("tokenizer.json") || files.contains("tokenizer.model") else{return}
                let bits=((info["quantization"] ?? info["quantization_config"]) as? Object)?["bits"] as? Int
                guard bits != nil || repo.lowercased().contains("mlx") || dir.path.lowercased().contains("/mlx/") else{return}
                let name=repo.components(separatedBy:"--").last ?? repo
                var model=LocalModel(backend:.mlx,name:name,path:dir.path,notes:bits.map{["\($0)bit"]} ?? [],maxContext:contextLimit(info))
                var meta=info
                if let template=dict(dir.appendingPathComponent("tokenizer_config.json"))?["chat_template"] as? String {meta["chat_template"]=template}
                model.readMetadata(meta)
                add(model)
            }
        }
        let env=ProcessInfo.processInfo.environment
        var paths=custom
        if defaults {
            paths += [".ollama/models",".lmstudio/models",".cache/lm-studio/models",".cache/huggingface/hub",
                      "Models","模型",".cache/modelscope/hub",".cache/llama.cpp","Library/Caches/llama.cpp",
                      "Library/Application Support/LM Studio/models","Library/Application Support/Jan/data/models",
                      "Library/Application Support/nomic.ai/GPT4All"].map{home.appendingPathComponent($0).path}
            for k in ["OLLAMA_MODELS","HF_HUB_CACHE","HUGGINGFACE_HUB_CACHE","LLAMA_CACHE","MODELSCOPE_CACHE"]{
                if let p=env[k],p.hasPrefix("/") {paths.append(p)}
            }
            if let p=env["HF_HOME"],p.hasPrefix("/") {paths.append(p+"/hub")}
            if let p=env["XDG_CACHE_HOME"],p.hasPrefix("/") {paths += [p+"/huggingface/hub",p+"/llama.cpp"]}
        }
        var roots=Set<String>()
        for s in paths {
            let root=URL(fileURLWithPath:s).resolvingSymlinksInPath()
            guard roots.insert(root.path).inserted,root.path != "/",root.path != home.path else{continue}
            if fm.fileExists(atPath:root.path+"/manifests") || fm.fileExists(atPath:root.path+"/manifests-v2"){ollama(root);continue}
            guard let e=fm.enumerator(at:root,includingPropertiesForKeys:[.fileSizeKey],options:[.skipsHiddenFiles,.skipsPackageDescendants]) else{continue}
            for case let u as URL in e {
                if ["blobs","node_modules","venv"].contains(u.lastPathComponent) || e.level>9 {e.skipDescendants();continue}
                if ["manifests","manifests-v2"].contains(u.lastPathComponent) {
                    let repo=u.deletingLastPathComponent()
                    if roots.insert(repo.path).inserted {ollama(repo)}
                    e.skipDescendants()
                }else if u.pathExtension.lowercased()=="gguf" || u.lastPathComponent=="config.json" {inspect(u)}
            }
        }
        if defaults {indexedFiles(inspect)}
        return found
    }
    static func merge(_ disk:[LocalModel],_ ollama:Object?,_ studio:Object?)->[LocalModel] {
        var models=disk
        let local=Dictionary(grouping:disk.indices.filter{disk[$0].backend == .ollama},by:{disk[$0].name})
        var seen=Set<String>()
        for item in ollama?["models"] as? [Object] ?? [] {
            guard let name=item["name"] as? String,isLocal(name,item),let size=item["size"] as? Int64,size>0,seen.insert(name).inserted else{continue}
            if let caps=item["capabilities"] as? [String],!caps.isEmpty,!caps.contains("completion") {continue}
            var model=LocalModel(backend:.external,name:name,size:size,maxContext:contextLimit(item))
            if let copies=local[name],copies.count==1,let i=copies.first,disk[i].size==size {
                model.notes=disk[i].notes
                model.capabilities=disk[i].capabilities
                model.maxContext=disk[i].maxContext ?? model.maxContext
                model.diskUsageID=disk[i].usageID
                model.readMetadata(item)
                models[i]=model
            }else{model.readMetadata(item);models.append(model)}
        }
        seen.removeAll()
        for item in studio?["models"] as? [Object] ?? [] {
            guard item["type"] as? String=="llm",let name=item["key"] as? String,isLocal(name,item),seen.insert(name).inserted else{continue}
            var model=LocalModel(backend:.studio,name:name,size:item["size_bytes"] as? Int64 ?? 0,maxContext:contextLimit(item))
            model.readMetadata(item)
            models.append(model)
        }
        return models.sorted{$0.menuTitle.localizedStandardCompare($1.menuTitle) == .orderedAscending}
    }
}
