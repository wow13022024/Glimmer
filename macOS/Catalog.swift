import Foundation
import CryptoKit
import CoreServices
import SQLite3
typealias Object = [String:Any]
let home = FileManager.default.homeDirectoryForCurrentUser
let fm = FileManager.default
// stat follows Hugging Face snapshot links and excludes directories, devices and FIFOs.
func regularSize(_ file:URL)->Int64? {
    var info=stat()
    guard stat(file.path,&info)==0,info.st_mode & S_IFMT == S_IFREG else{return nil}
    return info.st_size
}
private func jsonData(_ file:URL)->Data? {
    guard let size=regularSize(file),size>0,size<=32*1024*1024 else{return nil}
    return try? Data(contentsOf:file)
}
func dict(_ file:URL)->Object? {
    guard let data=jsonData(file) else{return nil}
    return (try? JSONSerialization.jsonObject(with:data)) as? Object
}
struct Issue:LocalizedError {
    let message:String
    init(_ text:String){message=text}
    var errorDescription:String? {message}
}
enum Backend:String,Codable {case ollama="Ollama", external="Ollama 服务", gguf="GGUF", mlx="MLX", studio="LM Studio", compatible="本机 API"}
enum APIEngine:String,Codable {
    case llama="llama.cpp",kobold="KoboldCpp",mlx="MLX-LM",vlm="MLX-VLM",vllm="vLLM",sglang="SGLang"
}
struct LocalModel:Identifiable,Equatable,Codable {
    let backend:Backend
    let name:String
    var path:String=""
    var notes:[String]=[]
    var size:Int64=0
    var maxContext:Int?
    var diskUsageID:String?
    var capabilities:[String]?
    var servicePort:Int?
    var manifestPath:String?
    var manifestDigest:String?
    var separateService:Bool?
    var repository:String?
    var mlxType:String?
    var apiEngine:APIEngine?
    var apiOwner:String?
    var legacyAPIUsageID:String?
    // Keep the original disk identity when discovery replaces a model with its live service.
    var usageID:String {diskUsageID ?? legacyAPIUsageID ?? Data(SHA256.hash(data:Data(id.utf8))).base64EncodedString()}
    // Preferences use K units. Division by 1024 also preserves a non-round token limit exactly.
    var contexts:[Double] {
        let limit=Double(maxContext ?? 65536)/1024
        var values=[Double](), k=8.0
        while k<limit {values.append(k);k*=2}
        return values+[limit]
    }
    var showsPort:Bool {backend == .compatible || separateService==true}
    var id:String {
        // An automatically identified service can move. Manual and ambiguous endpoints stay pinned.
        if let apiEngine {
            let scope=separateService==true ? String(servicePort ?? 0):""
            return [backend.rawValue,apiEngine.rawValue,apiOwner ?? "",scope,name].joined(separator:"|")
        }
        return backend.rawValue+"|"+(showsPort ? String(servicePort ?? 0):path)+"|"+name
    }
    // FileManager may enumerate /var as /private/var. Keep stored paths and IDs intact.
    var catalogPath:String {
        let source=manifestPath ?? repository ?? path
        return source.hasPrefix("/private/") ? (source as NSString).standardizingPath:source
    }

    // Recheck a disk selection or a service's fallback before using its local files.
    func verifiedRepository()->String? {
        guard let root=backend == .ollama ? path:repository,root.hasPrefix("/"),
              let manifestPath,let manifestDigest else{return nil}
        let url=URL(fileURLWithPath:manifestPath).resolvingSymlinksInPath()
        let prefix=URL(fileURLWithPath:root).resolvingSymlinksInPath().path+"/"
        guard ["manifests/","manifests-v2/"].contains(where:{url.path.hasPrefix(prefix+$0)}),
              LocalModel(backend:.ollama,name:name,path:root).usageID==usageID,
              Catalog.verifiedManifest(url,root:URL(fileURLWithPath:root),digest:manifestDigest) else{return nil}
        return root
    }
    // Only presentation changes. Paths, service names, preference keys and usage IDs stay raw.
    private static let spellings=["Qwen","DeepSeek","Llama","Gemma","Mistral","Mixtral","Phi","GLM","MiniMax","Yi","GPT","OSS","QwQ",
                                  "Instruct","Chat","Coder","Thinking","Base","Distill","VL","MoE","IT","MLX","GGUF","DFlash2","NVFP4"]
        .reduce(into:[String:String]()) {$0[$1.lowercased()]=$1}
    var title:String {displayTitle(badges)}
    func displayTitle(_ labels:[String])->String {
        let start=name.lastIndex(of:"/").map{name.index(after:$0)} ?? name.startIndex
        let raw=String(name[start...]).replacingOccurrences(of:#"(?i):latest$"#,with:"",options:.regularExpression)
        let tags=labels.filter{!$0.isEmpty}.map { label in
            label.replacingOccurrences(of:#"(?i)^([2-8])bit$"#,with:"$1-bit",options:.regularExpression)
                .split(whereSeparator:{"-_ ".contains($0)}).map{NSRegularExpression.escapedPattern(for:String($0))}
                .joined(separator:#"[-_ ]?"#)
        }.filter{!$0.isEmpty}.joined(separator:"|")
        var text=raw
        if !tags.isEmpty {
            text=text.replacingOccurrences(of:"(?i)(?:^|[-_.: ])(?:"+tags+")(?=$|[-_.: ])",with:"",options:.regularExpression)
                .trimmingCharacters(in:CharacterSet(charactersIn:"-_.: "))
        }
        guard !text.isEmpty else{return name}
        text=text.replacingOccurrences(of:#"(?i)^qwen[-_ ]+(?=\d)"#,with:"Qwen",options:.regularExpression)
        text=text.replacingOccurrences(of:#"(?i)^(llama|gemma|phi|glm)[_ -]*(?=\d)"#,with:"$1-",options:.regularExpression)
        text=text.replacing(#/(^|[-_: ]+)([a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)(?=$|[-_: ])/#) { match in
            let word=String(match.2), key=word.lowercased()
            let sep=match.1.isEmpty ? "" : (match.1.first==" " ? " ":"-")
            if key.wholeMatch(of:#/\d+(?:\.\d+)?b/#) != nil {return (sep.isEmpty ? "":" ")+word.uppercased()}
            if key.wholeMatch(of:#/[rv]\d+(?:\.\d+)?/#) != nil {return sep+word.uppercased()}
            if key.wholeMatch(of:#/a\d+(?:\.\d+)?b/#) != nil {return (sep.isEmpty ? "":"-")+word.uppercased()}
            if let spelling=Self.spellings[key] {return sep+spelling}
            let family=key.prefix(while:{$0.isLetter})
            let version=key.dropFirst(family.count)
            if let spelling=Self.spellings[String(family)],version.wholeMatch(of:#/\d+(?:\.\d+)*/#) != nil {
                return sep+spelling+String(version)
            }
            return String(match.1)+word
        }
        return String(name[..<start])+text
    }
    var badges:[String] {
        let mlx = (backend == .ollama || backend == .external) && name=="qwen4:35b-a3b-dflash2-nvfp4"
        var labels=[mlx ? "MLX":backend.rawValue]
        func add(_ value:String) {
            let label=value.uppercased().replacingOccurrences(of:#"^([2-8])[-_ ]?BIT$"#,with:"$1bit",options:.regularExpression)
            let tag=label=="DFLASH2" ? "DFlash2":label
            if !labels.contains(tag) {labels.append(tag)}
        }
        if let apiEngine {add(apiEngine.rawValue)}
        let lower=(name.split(separator:"/").last ?? "").lowercased()
        if backend != .gguf,
           lower.range(of:#"(?:^|[-_: ])mlx(?=$|[-_: ])"#,options:.regularExpression) != nil {add("MLX")}
        if lower.contains("nvfp4") {add("NVFP4")}
        else if let quant=notes.first(where:{$0 != "DFlash2"}) {add(quant)}
        else if let match=lower.range(of:#"(?<![a-z0-9])(?:i?q[1-8](?:_(?:k(?:_x{0,3}[sml])?|[01](?:_[48]_[48])?|x{0,3}[sl]|nl|m))?|[2-8][- _]?bit|mxfp[48]|bf16|fp16)(?![a-z0-9])"#,options:.regularExpression) {
            add(String(lower[match]))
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
    var techniques:[String] {
        var labels=[backend.rawValue.uppercased()]
        if showsPort,let port=servicePort {labels.append("127.0.0.1:\(port)")}
        for label in badges.map({$0.uppercased()}) where !labels.contains(label) {labels.append(label)}
        return labels
    }
    var capabilityLabels:[String] {
        let aliases=["TEXT":"文本","IMAGE":"视觉","图像":"视觉","AUDIO":"音频","VIDEO":"视频","VISION":"视觉",
                     "TOOLS":"工具","THINKING":"思考","REASONING":"思考"]
        let order=["文本","视觉","音频","视频","工具","思考"]
        let values=(capabilities ?? []).map{aliases[$0.uppercased()] ?? $0.uppercased()}
        var labels=order.filter{values.contains($0)}
        for value in values where !labels.contains(value) {labels.append(value)}
        return labels
    }
    var menuTitle:String {
        let suffix=showsPort ? servicePort.map{" · 127.0.0.1:\($0)"} ?? "":""
        return name+" · "+backend.rawValue+suffix
    }
}
enum Catalog {
    private static func manifestDigest(_ data:Data)->String {
        SHA256.hash(data:data).map{String(format:"%02x",$0)}.joined()
    }
    static func manifestDigest(_ url:URL)->String? {jsonData(url).map(manifestDigest)}
    private static func blob(_ layer:Object?,in root:URL)->URL? {
        guard let digest=layer?["digest"] as? String,
              digest.range(of:"^sha256:[0-9a-fA-F]{64}$",options:.regularExpression) != nil else{return nil}
        return root.appendingPathComponent("blobs/"+digest.replacingOccurrences(of:":",with:"-"))
    }
    // Check the same files during discovery and launch. /api/tags includes config in the size.
    private static func manifestSize(_ manifest:Object,root:URL,model:inout LocalModel)->Int64? {
        guard var parts=manifest["layers"] as? [Object],!parts.isEmpty,parts.count<=20000 else{return nil}
        let gguf=parts.first{$0["mediaType"] as? String=="application/vnd.ollama.image.model"} ?? parts.first{
            guard let name=($0["name"] as? String)?.lowercased() else{return false}
            return name.hasSuffix(".gguf") && !name.contains("mmproj") && !name.contains("dflash2-draft")
        }
        if let gguf {
            guard let file=blob(gguf,in:root),let header=ggufHeader(file),readGGUF(header,into:&model) else{return nil}
        }else if !parts.contains(where:{
            $0["mediaType"] as? String=="application/vnd.ollama.image.tensor" || ($0["name"] as? String)?.hasSuffix(".safetensors")==true
        }) {return nil}
        if let config=manifest["config"] as? Object {parts.append(config)}
        var total:Int64=0
        for part in parts {
            if Task.isCancelled {return nil}
            guard let file=blob(part,in:root),let bytes=regularSize(file),bytes>0,bytes<=Int64.max-total,
                  fm.isReadableFile(atPath:file.path) else{return nil}
            if let expected=part["size"] as? Int64,expected != bytes {return nil}
            total+=bytes
        }
        return total
    }
    static func verifiedManifest(_ url:URL,root:URL,digest:String)->Bool {
        guard let data=jsonData(url),manifestDigest(data)==digest,
              let manifest=(try? JSONSerialization.jsonObject(with:data)) as? Object else{return false}
        var check=LocalModel(backend:.ollama,name:"")
        return manifestSize(manifest,root:root,model:&check) != nil
    }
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
        if let modalities=info["modalities"] as? [String] {flags.formUnion(modalities.map{$0.lowercased()})}
        let names=[("completion","文本"),("text","文本"),("image","视觉"),("vision","视觉"),("tools","工具"),("thinking","思考"),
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
                      info["max_context_length"],info["context_length"],info["max_model_len"]] {
            if let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
               let count=Int(exactly:n),count>0,count<=Int32.max {return count}
        }
        return nil
    }
    // Read a bounded prefix only. Skip metadata by GGUF type, never search arbitrary tokenizer strings.
    @discardableResult private static func readGGUF(_ data:Data,into model:inout LocalModel)->Bool {
        data.withUnsafeBytes { bytes -> Bool in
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
                  read(UInt64.self) != nil,let count=read(UInt64.self),count>0 else{return false}
            // Tokenizer metadata can extend past the bounded prefix of a valid file.
            let partial=data.count==1024*1024
            let widths=[1,1,2,2,4,4,4,1,0,0,8,8,8]
            var contextKey:String?
            for _ in 0..<count {
                guard let key=string(),var type=read(UInt32.self) else{return partial}
                if key=="general.architecture",type==8 {
                    guard let arch=string(),!arch.isEmpty,
                          !["clip","bert","nomic-bert","jina-bert","t5encoder","wavtokenizer-dec"].contains(arch.lowercased()) else{return false}
                    contextKey=arch+".context_length"
                    continue
                }
                if key=="general.type",type==8 {
                    guard let kind=string(),kind != "adapter",kind != "imatrix" else{return false}
                    continue
                }
                if key.hasSuffix(".context_length"),key.split(separator:".").count==2,
                   contextKey==nil || key==contextKey,[4,5,10,11].contains(type) {
                    let n=type<10 ? read(UInt32.self).map(UInt64.init):read(UInt64.self)
                    guard let n,n>0,n<=Int32.max else{return partial}
                    model.maxContext=Int(n)
                    continue
                }
                if key=="tokenizer.chat_template",type==8 {
                    guard let template=string() else{return partial}
                    if model.capabilities==nil {model.readMetadata(["chat_template":template])}
                    continue
                }
                var length:UInt64=1
                if type==9 {
                    guard let element=read(UInt32.self),let n=read(UInt64.self) else{return partial}
                    type=element;length=n
                }
                guard type<widths.count,type != 9 else{return false}
                if type==8 {
                    for _ in 0..<length {
                        guard let n=read(UInt64.self),n<=bytes.count-offset else{return partial}
                        offset+=Int(n)
                    }
                }else{
                    let width=widths[Int(type)]
                    guard length<=(bytes.count-offset)/width else{return partial}
                    offset+=Int(length)*width
                }
            }
            return contextKey != nil
        }
    }
    private static func ggufHeader(_ url:URL,limit:Int=1024*1024)->Data? {
        guard (regularSize(url) ?? 0)>=24,let f=try? FileHandle(forReadingFrom:url) else{return nil}
        defer {try? f.close()}
        guard let data=try? f.read(upToCount:limit),data.count>=24,data.starts(with:"GGUF".utf8),
              [2,3].contains(data[4]),data[5..<8].allSatisfy({$0==0}) else{return nil}
        return data
    }
    private static func isLocal(_ name:String,_ info:Object)->Bool {
        guard info["remote_host"]==nil,info["remote_model"]==nil,!name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty else{return false}
        let tag=name.lowercased()
        return !tag.hasSuffix("-cloud") && !tag.hasSuffix(":cloud") && !tag.contains(":cloud-")
    }
    private static func localItem(_ url:URL)->Bool {
        let path=url.path+"/"
        guard !path.hasPrefix("/System/"),!path.hasPrefix("/Network/"),!path.hasPrefix("/net/"),
              !["/.Trash","/.timemachine/",".app/","/Library/CloudStorage/","/Library/Mobile Documents/"].contains(where:path.contains),
              let values=try? url.resourceValues(forKeys:[.volumeIsLocalKey,.isUbiquitousItemKey]) else{return false}
        return values.volumeIsLocal==true && values.isUbiquitousItem != true
    }

    // The desktop app can override OLLAMA_MODELS. Read only the one location setting.
    private static func ollamaDirectory(_ file:URL)->String? {
        guard localItem(file.resolvingSymlinksInPath()),(regularSize(file) ?? 0)>0 else{return nil}
        var db:OpaquePointer?,statement:OpaquePointer?
        defer {sqlite3_finalize(statement);sqlite3_close(db)}
        guard sqlite3_open_v2(file.path,&db,SQLITE_OPEN_READONLY,nil)==SQLITE_OK,
              sqlite3_prepare_v2(db,"SELECT models FROM settings WHERE id = 1",-1,&statement,nil)==SQLITE_OK,
              sqlite3_step(statement)==SQLITE_ROW,let value=sqlite3_column_text(statement,0) else{return nil}
        return String(cString:value)
    }

    private static func searchPaths(_ env:[String:String],_ userHome:URL)->[String] {
        func relative(_ path:String)->String {userHome.appendingPathComponent(path).path}
        var paths=[".ollama/models",".cache/huggingface/hub","Models","模型",".cache/modelscope/hub",
                   ".cache/llama.cpp","Library/Caches/llama.cpp","Library/Application Support/Jan/data/models",
                   "Library/Application Support/nomic.ai/GPT4All"].map(relative)
        func add(_ value:String?,_ suffix:String="") {
            guard let value,!value.contains("\0") else{return}
            if value.hasPrefix("/") {paths.append(value+suffix)}
            else if value.hasPrefix("~/") {paths.append(relative(String(value.dropFirst(2)))+suffix)}
        }
        for key in ["OLLAMA_MODELS","HF_HUB_CACHE","HUGGINGFACE_HUB_CACHE","TRANSFORMERS_CACHE","LLAMA_CACHE",
                    "LLAMA_ARG_MODELS_DIR","LLAMA_ARG_MODEL","MODELSCOPE_CACHE"] {add(env[key])}
        add(env["HF_HOME"],"/hub")
        for name in ["huggingface/hub","llama.cpp","modelscope/hub"] {add(env["XDG_CACHE_HOME"],"/"+name)}
        let ollama=userHome.appendingPathComponent("Library/Application Support/Ollama")
        add(ollamaDirectory(ollama.appendingPathComponent("db.sqlite")))
        let legacy=ollama.appendingPathComponent("config.json")
        if localItem(legacy.resolvingSymlinksInPath()) {add((dict(legacy)?["settings"] as? Object)?["Models"] as? String)}
        for base in [".lmstudio",".cache/lm-studio","Library/Application Support/LM Studio"] {
            add(relative(base+"/models"))
            let settings=userHome.appendingPathComponent(base+"/settings.json")
            if localItem(settings.resolvingSymlinksInPath()) {add(dict(settings)?["downloadsFolder"] as? String)}
        }
        // Look only at the top level of local volumes. Do not walk whole disks or network shares.
        var locations=[userHome]
        if userHome==home {
            locations.append(URL(fileURLWithPath:"/Users/Shared"))
            let keys:[URLResourceKey]=[.volumeIsLocalKey,.volumeIsInternalKey,.volumeIsReadOnlyKey]
            for volume in fm.mountedVolumeURLs(includingResourceValuesForKeys:keys,options:.skipHiddenVolumes) ?? [] {
                guard volume.path.hasPrefix("/Volumes/"),let flags=try? volume.resourceValues(forKeys:Set(keys)),
                      flags.volumeIsLocal==true,flags.volumeIsInternal==false,flags.volumeIsReadOnly==false else{continue}
                locations.append(volume)
            }
        }
        for location in locations {
            guard !Task.isCancelled,let top=fm.enumerator(at:location,includingPropertiesForKeys:nil,
                    options:[.skipsHiddenFiles,.skipsSubdirectoryDescendants,.skipsPackageDescendants]) else{continue}
            for case let url as URL in top.prefix(512) {
                let name=url.lastPathComponent.lowercased()
                if name.hasSuffix(".gguf") || name.contains("模型") ||
                    name.range(of:#"(^|[ ._-])(ai|llms?|models?|mlx|gguf|huggingface|modelscope|ollama|llama\.cpp|lm[ -]?studio)($|[ ._-])"#,options:.regularExpression) != nil {
                    paths.append(url.path)
                }
            }
        }
        return paths
    }

    // Spotlight can locate individual model files and relocated Ollama repositories.
    private static func indexedFiles(_ inspect:(URL)->Void) {
        let filter = #"(kMDItemFSName == "*.gguf"cd || kMDItemFSName == "model*.safetensors"cd || kMDItemFSName == "manifests" || kMDItemFSName == "manifests-v2")"#
        guard let query=MDQueryCreate(nil,filter as CFString,nil,nil) else{return}
        MDQuerySetSearchScope(query,[kMDQueryScopeComputerIndexed!] as CFArray,0)
        guard MDQueryExecute(query,CFOptionFlags(kMDQuerySynchronous.rawValue)) else{return}
        for i in 0..<min(MDQueryGetResultCount(query),12000) {
            if Task.isCancelled {return}
            // Spotlight can return a hit without a cached kMDItemPath column.
            guard let value=MDQueryGetResultAtIndex(query,i) else{continue}
            let item=Unmanaged<MDItem>.fromOpaque(value).takeUnretainedValue()
            guard let path=MDItemCopyAttribute(item,kMDItemPath) as? String,
                  !path.contains("/Library/Containers/"),!path.contains("/Library/Group Containers/") else{continue}
            let url=URL(fileURLWithPath:path,isDirectory:false)
            guard localItem(url) else{continue}
            inspect(url.pathExtension.lowercased()=="safetensors" ? url.deletingLastPathComponent().appendingPathComponent("config.json"):url)
        }
    }
    private static func ggufSize(_ u:URL)->Int64? {
        let name=u.deletingPathExtension().lastPathComponent
        guard !name.lowercased().contains("mmproj"),!name.lowercased().contains("dflash2-draft"),
              var size=regularSize(u) else{return nil}
        if let match=name.range(of:#"-\d{5}-of-\d{5}$"#,options:.regularExpression) {
            guard name[match].hasPrefix("-00001-of-"),let total=Int(name.suffix(5)),(1...512).contains(total) else{return nil}
            for part in 2..<(total+1) {
                let file=String(name[..<match.lowerBound])+String(format:"-%05d-of-%05d.",part,total)+u.pathExtension
                let next=u.deletingLastPathComponent().appendingPathComponent(file)
                guard let bytes=regularSize(next),bytes<=Int64.max-size,ggufHeader(next,limit:24) != nil else{return nil}
                size+=bytes
            }
        }
        return size
    }
    static func validGGUF(_ model:LocalModel)->Bool {
        let url=URL(fileURLWithPath:model.path)
        guard let size=ggufSize(url),model.size==0 || model.size==size else{return false}
        guard let header=ggufHeader(url) else{return false}
        var check=model
        return readGGUF(header,into:&check)
    }
    static func files(_ custom:[String],defaults:Bool=true,environment:[String:String]=ProcessInfo.processInfo.environment,
                      userHome:URL=home,useIndex:Bool=true)->[LocalModel] {
        var found=[LocalModel](), seen=Set<String>()
        var repositories=Set<String>()
        func add(_ m:LocalModel){if seen.insert(m.id).inserted{found.append(m)}}
        func ollama(_ root:URL){
            guard repositories.insert(root.path).inserted,
                  localItem(root.appendingPathComponent("blobs").resolvingSymlinksInPath()) else{return}
            func blob(_ layer:Object?)->URL? {Catalog.blob(layer,in:root)}
            for folder in ["manifests-v2","manifests"] {
                let base=root.appendingPathComponent(folder)
                guard localItem(base.resolvingSymlinksInPath()),
                      let e=fm.enumerator(at:base,includingPropertiesForKeys:[.isRegularFileKey],options:[.skipsHiddenFiles]) else{continue}
                for case let url as URL in e.prefix(12000) {
                    if Task.isCancelled {return}
                    if e.level>9 {e.skipDescendants();continue}
                    // A directory enumerator can canonicalize the root (e.g. /var to /private/var).
                    let parts=Array(url.pathComponents.suffix(e.level))
                    guard parts.count>=4,let data=jsonData(url),let manifest=(try? JSONSerialization.jsonObject(with:data)) as? Object,
                          let layers=manifest["layers"] as? [Object], !layers.isEmpty else{continue}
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
                    var m=LocalModel(backend:.ollama,name:tag,path:root.path)
                    guard let bytes=manifestSize(manifest,root:root,model:&m) else{continue}
                    // DFlash models have a separate draft/config.json with a different limit.
                    let main=layers.first{$0["name"] as? String=="config.json"}
                    let primary=blob(main).flatMap(dict)
                    m.size=bytes
                    m.maxContext=contextLimit(primary) ?? contextLimit(info) ?? m.maxContext
                    m.manifestPath=url.path
                    m.manifestDigest=manifestDigest(data)
                    if let primary {m.readMetadata(primary)}
                    m.readMetadata(info)
                    add(m)
                }
            }
        }
        var visited=Set<String>()
        func inspect(_ u:URL){
            if ["manifests","manifests-v2"].contains(u.lastPathComponent) {
                ollama(u.deletingLastPathComponent().resolvingSymlinksInPath())
                return
            }
            // Preserve a snapshot's directory identity even if config.json is a link into blobs/.
            let target=u.resolvingSymlinksInPath()
            let key=u.lastPathComponent=="config.json" ? u.deletingLastPathComponent().resolvingSymlinksInPath().path:target.path
            guard !visited.contains(key),localItem(target) else{return}
            if u.pathExtension.lowercased()=="gguf" {
                let name=u.deletingPathExtension().lastPathComponent
                guard let size=ggufSize(u),let header=ggufHeader(u) else{return}
                visited.insert(key)
                var model=LocalModel(backend:.gguf,name:name,path:u.path,size:size)
                if readGGUF(header,into:&model) {add(model)}
            } else if u.lastPathComponent=="config.json" {
                visited.insert(key)
                let dir=u.deletingLastPathComponent()
                let repo=dir.deletingLastPathComponent().lastPathComponent=="snapshots" ? dir.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent : dir.lastPathComponent
                guard let info=dict(u),let type=info["model_type"] as? String,!type.isEmpty else{return}
                let text=info["text_config"] as? Object
                let quant=(info["quantization"] ?? info["quantization_config"] ?? text?["quantization_config"]) as? Object
                let bits=quant?["bits"] as? Int
                if let architectures=info["architectures"] as? [String],!architectures.isEmpty,
                   architectures.allSatisfy({$0.range(of:"(?i)For(MaskedLM|SequenceClassification|TokenClassification|ImageClassification)|Embedding|EncoderModel|^CLIP|^Whisper|^Bert",options:.regularExpression) != nil}) {return}
                if let quant,let method=(quant["quant_method"] as? String)?.lowercased() {
                    switch method {
                    case "gptq","awq":
                        // MLX-LM can convert packed 4-bit checkpoints without non-contiguous groups.
                        guard bits==4,let map=dict(dir.appendingPathComponent("model.safetensors.index.json"))?["weight_map"] as? [String:String],
                              !map.keys.contains(where:{$0.hasSuffix(".g_idx")}) else{return}
                        let packed=map.keys.filter{$0.hasSuffix(".qweight")}
                        guard !packed.isEmpty,packed.allSatisfy({map[String($0.dropLast(8))+".scales"] != nil}) else{return}
                    case "compressed-tensors":
                        guard let format=quant["format"] as? String,
                              ["pack-quantized","nvfp4-pack-quantized","mxfp4-pack-quantized"].contains(format) else{return}
                    case "modelopt":
                        guard ((quant["quantization"] as? Object) ?? quant)["quant_algo"] as? String=="NVFP4" else{return}
                    case "mlx","bitnet","mxfp4","mxfp8","fp8":break
                    default:return
                    }
                }
                guard let size=try? MLXRuntime.validatedSize(in:dir,config:info) else{return}
                let name=repo.components(separatedBy:"--").last ?? repo
                var model=LocalModel(backend:.mlx,name:name,path:dir.path,notes:bits.map{["\($0)bit"]} ?? [],size:size,maxContext:contextLimit(info))
                model.mlxType=type
                var meta=info
                if let template=dict(dir.appendingPathComponent("tokenizer_config.json"))?["chat_template"] as? String {meta["chat_template"]=template}
                model.readMetadata(meta)
                add(model)
            }
        }
        let paths=custom+(defaults ? searchPaths(environment,userHome):[])
        var roots:Set<String>=["/","/Users","/Volumes","/Applications","/Library","/private","/usr","/opt",
                               home.path,userHome.resolvingSymlinksInPath().path]
        for s in paths where s.hasPrefix("/") && !s.contains("\0") {
            if Task.isCancelled {return []}
            let source=URL(fileURLWithPath:s,isDirectory:false)
            let root=source.resolvingSymlinksInPath()
            guard roots.insert(root.path).inserted,localItem(root) else{continue}
            if source.pathExtension.lowercased()=="gguf" || ["config.json","manifests","manifests-v2"].contains(source.lastPathComponent) {
                inspect(source)
                continue
            }
            guard let e=fm.enumerator(at:root,includingPropertiesForKeys:[.fileSizeKey],options:[.skipsHiddenFiles,.skipsPackageDescendants]) else{continue}
            for case let u as URL in e.prefix(20000) {
                if Task.isCancelled {return []}
                if ["blobs","node_modules","venv"].contains(u.lastPathComponent) || e.level>9 {e.skipDescendants();continue}
                if ["manifests","manifests-v2"].contains(u.lastPathComponent) {
                    inspect(u)
                    e.skipDescendants()
                }else if u.pathExtension.lowercased()=="gguf" || u.lastPathComponent=="config.json" {inspect(u)}
            }
        }
        if defaults && useIndex && !Task.isCancelled {indexedFiles(inspect)}
        return found
    }
    static func serviceModels(_ kind:Backend,_ listing:Object?,previous:[LocalModel]=[],engines:[Int:APIEngine]=[:])->[LocalModel] {
        let key=kind == .studio ? "key":kind == .compatible ? "id":"name"
        let prior=Dictionary(grouping:previous.filter{$0.backend==kind},by:\.name)
        var seen=Set<String>(), found=[LocalModel]()
        for item in listing?["models"] as? [Object] ?? [] {
            guard let name=item[key] as? String,name.count<=512,isLocal(name,item),
                  item["owned_by"] as? String != "glimmer" else{continue}
            let port=item["servicePort"] as? Int
            let bytes=item[kind == .studio ? "size_bytes":"size"] as? Int64 ?? 0
            if kind == .studio && item["type"] as? String != "llm" {continue}
            if kind == .compatible {
                guard let port,(1024...65535).contains(port) else{continue}
                if let object=item["object"],object as? String != "model" {continue}
                let type=(item["type"] as? String ?? "").lowercased()
                if ["embedding","embeddings","rerank","reranker"].contains(type) {continue}
            }
            if kind == .external {
                guard bytes>0 else{continue}
                if let caps=item["capabilities"] as? [String],!caps.isEmpty,!caps.contains("completion") {continue}
            }
            guard seen.insert("\(port ?? 0)|"+name).inserted else{continue}
            var model=LocalModel(backend:kind,name:name,size:bytes,maxContext:contextLimit(item),servicePort:port)
            if kind == .compatible,let port {
                model.apiEngine=engines[port]
                let owner=item["owned_by"] as? String ?? ""
                model.apiOwner=Data(SHA256.hash(data:Data(owner.utf8))).base64EncodedString()
            }
            if kind == .external,let digest=item["digest"] as? String,!digest.isEmpty {
                model.manifestDigest=digest.lowercased().replacingOccurrences(of:#"^sha256:"# ,with:"",options:.regularExpression)
            }
            model.readMetadata(item)
            // /api/tags often omits /api/show fields. Never inherit paths or service identity.
            if let port,let digest=model.manifestDigest,!digest.isEmpty,
               let cached=prior[name]?.first(where:{$0.servicePort==port && $0.size==bytes && $0.manifestDigest==digest}) {
                if model.maxContext==nil {model.maxContext=cached.maxContext}
                if model.capabilities==nil {model.capabilities=cached.capabilities}
                if model.notes.isEmpty {model.notes=cached.notes}
            }
            found.append(model)
        }
        if kind == .compatible {
            let groups=Dictionary(grouping:found.indices,by:{found[$0].id})
            let pinned=Set(previous.filter{$0.backend==kind && $0.separateService==true}.map(\.id))
            for indices in groups.values {
                for i in indices where found[i].apiEngine != nil {
                    var scoped=found[i]
                    scoped.separateService=true
                    if indices.count>1 || pinned.contains(scoped.id) {found[i]=scoped}
                    // Before engine detection, API usage was keyed by the original port.
                    let current=found[i]
                    if let old=prior[current.name]?.first(where:{$0.id==current.id}) {
                        found[i].legacyAPIUsageID=old.legacyAPIUsageID
                    }else if let legacy=prior[current.name]?.first(where:{$0.apiOwner==nil && $0.servicePort==current.servicePort}) {
                        found[i].legacyAPIUsageID=legacy.usageID
                    }
                }
            }
            return found
        }
        let byName=Dictionary(grouping:found,by:\.name)
        let scoped=Set(previous.filter{$0.backend==kind && $0.separateService==true}.map(\.name))
        for i in found.indices where scoped.contains(found[i].name) || byName[found[i].name]!.count>1 {
            found[i].separateService=true
        }
        return found
    }

    // Replacing one folder must not drop other libraries or the live endpoint's usage history.
    static func excluding(_ folder:String,from models:[LocalModel],keeping folders:[String]=[],preserveHidden:Bool=false)->[LocalModel] {
        func prefix(_ path:String)->String {URL(fileURLWithPath:path).resolvingSymlinksInPath().path+"/"}
        let root=prefix(folder),retained=folders.map(prefix)
        return models.compactMap{model in
            let file=model.catalogPath+"/"
            guard file.hasPrefix(root),!retained.contains(where:{file.hasPrefix($0)}) else{return model}
            // A parent scan skips hidden subdirectories such as .cache/huggingface.
            if preserveHidden && file.dropFirst(root.count-1).contains("/.") {return model}
            guard model.backend == .external else{return nil}
            var service=model
            service.repository=nil
            service.manifestPath=nil
            return service
        }
    }

    static func merge(_ disk:[LocalModel],_ ollama:Object?,_ studio:Object?,_ compatible:Object?=nil,previous:[LocalModel]=[],engines:[Int:APIEngine]=[:])->[LocalModel] {
        var models=disk+serviceModels(.external,ollama,previous:previous)+serviceModels(.studio,studio,previous:previous)
        // A native endpoint that lists only cloud/embedding models must not reappear
        // through its less descriptive OpenAI-compatible listing.
        let nativePorts=Set([ollama,studio].flatMap{$0?["models"] as? [Object] ?? []}.compactMap{$0["servicePort"] as? Int})
        models+=serviceModels(.compatible,compatible,previous:previous,engines:engines).filter{!nativePorts.contains($0.servicePort ?? 0)}
        let local=Dictionary(grouping:models.indices.filter{models[$0].backend == .ollama},by:{models[$0].name})
        var links=[Int:[Int]]()
        for i in models.indices where models[i].backend == .external {
            let service=models[i]
            let matches=local[service.name]?.filter{
                models[$0].size==service.size && (service.manifestDigest==nil || service.manifestDigest==models[$0].manifestDigest)
            } ?? []
            if matches.count==1 {links[matches[0],default:[]].append(i)}
        }
        var merged=Set<Int>()
        for (source,targets) in links where targets.count==1 {
            let copy=models[source],i=targets[0]
            if let linked=models[i].diskUsageID,linked != copy.usageID,
               models[i].repository != nil || models[i].manifestDigest==nil {continue}
            if models[i].notes.isEmpty {models[i].notes=copy.notes}
            if models[i].capabilities==nil {models[i].capabilities=copy.capabilities}
            if let limit=copy.maxContext {models[i].maxContext=limit}
            models[i].diskUsageID=copy.usageID
            if models[i].manifestDigest != nil {
                models[i].repository=copy.path
                models[i].manifestPath=copy.manifestPath
            }
            merged.insert(source)
        }
        return models.indices.filter{!merged.contains($0)}.map{models[$0]}.sorted{
            let order=$0.menuTitle.localizedStandardCompare($1.menuTitle)
            return order == .orderedSame ? $0.id<$1.id : order == .orderedAscending
        }
    }
}

/// Resolve the engine before stopping a running model and again at launch.
enum MLXRuntime {
    private static func server(in bin:URL)->URL? {
        let file=bin.appendingPathComponent("mlx_lm.server")
        guard fm.isExecutableFile(atPath:file.path),(regularSize(file) ?? 0)>0,
              let handle=try? FileHandle(forReadingFrom:file) else{return nil}
        defer {try? handle.close()}
        // A moved venv can leave an executable launcher pointing at a missing interpreter.
        if let data=try? handle.read(upToCount:1024),data.starts(with:"#!".utf8),
           let interpreter=String(decoding:data.dropFirst(2),as:UTF8.self).split(whereSeparator:\.isWhitespace).first,
           interpreter.hasPrefix("/"),!fm.isExecutableFile(atPath:String(interpreter)) {return nil}
        return file
    }

    private static func virtualServer(in root:URL)->URL? {
        guard fm.isReadableFile(atPath:root.appendingPathComponent("pyvenv.cfg").path) else{return nil}
        return server(in:root.appendingPathComponent("bin"))
    }

    // Only a user-selected project may supply a .venv. Never look beside downloaded weights.
    static func projectEnvironment(in folder:URL)->URL? {
        [folder,folder.appendingPathComponent(".venv"),folder.appendingPathComponent("venv")].first{virtualServer(in:$0) != nil}
    }

    private static func serverBins(_ env:[String:String],_ userHome:URL)->[URL] {
        func directory(_ key:String)->URL? {
            guard let value=env[key],value.hasPrefix("/") else{return nil}
            return URL(fileURLWithPath:value,isDirectory:true)
        }
        let data=directory("XDG_DATA_HOME") ?? userHome.appendingPathComponent(".local/share")
        let tools=directory("UV_TOOL_DIR") ?? data.appendingPathComponent("uv/tools")
        let bin=directory("UV_TOOL_BIN_DIR") ?? directory("XDG_BIN_HOME") ?? data.deletingLastPathComponent().appendingPathComponent("bin")
        let active=["VIRTUAL_ENV","UV_PROJECT_ENVIRONMENT","CONDA_PREFIX"].compactMap(directory).map{$0.appendingPathComponent("bin")}
        let path=(env["PATH"] ?? "").split(separator:":").filter{$0.hasPrefix("/")}.map{URL(fileURLWithPath:String($0))}
        var bins=active + [bin,tools.appendingPathComponent("mlx-lm/bin"),tools.appendingPathComponent("mlx_lm/bin"),
            data.appendingPathComponent("pipx/venvs/mlx-lm/bin"),userHome.appendingPathComponent(".local/bin"),userHome.appendingPathComponent(".lmstudio/bin"),
            URL(fileURLWithPath:"/opt/homebrew/bin"),URL(fileURLWithPath:"/usr/local/bin")] + path
        // Finder does not inherit an activated shell. Limit discovery to managed install roots,
        // never arbitrary projects, downloaded models or the uv wheel cache.
        var roots=[tools,data.appendingPathComponent("pipx/venvs")]
        roots+=[".virtualenvs",".venvs",".conda/envs","miniforge3/envs","miniconda3/envs",
                "anaconda3/envs","Library/Python","Library/Application Support/uv/tools"].map{userHome.appendingPathComponent($0)}
        if let pipx=directory("PIPX_HOME") {roots.append(pipx.appendingPathComponent("venvs"))}
        for root in roots {
            let names=(try? fm.contentsOfDirectory(atPath:root.path)) ?? []
            for name in names.filter({!$0.hasPrefix(".")}).sorted().prefix(128) {
                bins.append(root.appendingPathComponent(name+"/bin"))
            }
        }
        return bins
    }

    // Inspect installed Python packages as data. Do not execute an interpreter during discovery.
    private static func aliases(in package:URL)->[String:String] {
        let source=package.appendingPathComponent("utils.py")
        guard let size=regularSize(source),size<1024*1024,let data=jsonData(source),
              let text=String(data:data,encoding:.utf8),
              let block=text.firstMatch(of:#/(?m)^MODEL_REMAPPING\s*=\s*\{([^}]*)\}/#) else{return [:]}
        var names=[String:String]()
        for match in block.1.matches(of:#/["']([\w-]+)["']\s*:\s*["']([\w-]+)["']/#) {
            names[String(match.1)]=String(match.2)
        }
        return names
    }
    private static func modules(_ file:URL,matching types:Set<String>)->Set<String> {
        let roots=[file,file.resolvingSymlinksInPath()].map{$0.deletingLastPathComponent().deletingLastPathComponent()}
        var names=Set<String>()
        for root in Set(roots) {
            let lib=root.appendingPathComponent("lib")
            var sites=[lib.appendingPathComponent("python/site-packages")]
            for name in (try? fm.contentsOfDirectory(atPath:lib.path)) ?? [] where name.hasPrefix("python3.") {
                sites.append(lib.appendingPathComponent(name+"/site-packages"))
            }
            for site in sites {
                let package=site.appendingPathComponent("mlx_lm")
                let folder=package.appendingPathComponent("models")
                guard let files=try? fm.contentsOfDirectory(atPath:folder.path) else{continue}
                let aliases=aliases(in:package)
                let entries=Set(files)
                for type in types {
                    let name=aliases[type] ?? type
                    let python=entries.contains(name+".py")
                    guard python || entries.contains(name) else{continue}
                    let url=folder.appendingPathComponent(python ? name+".py":name+"/__init__.py")
                    guard (regularSize(url) ?? 0)>0,fm.isReadableFile(atPath:url.path) else{continue}
                    names.insert(type)
                }
            }
        }
        return names
    }

    // One pass per catalog, with exactly the same selection rules when a model starts.
    static func engines(for types:Set<String>,preferredEnvironment:String?=nil,
                        environment:[String:String]=ProcessInfo.processInfo.environment,userHome:URL=home)->[String:URL] {
        var result=[String:URL]()
        guard !types.isEmpty else{return result}
        var checked=Set<String>()
        func match(_ file:URL) {
            guard checked.insert(file.resolvingSymlinksInPath().path).inserted else{return}
            for name in modules(file,matching:types) where result[name]==nil {result[name]=file}
        }
        if let preferredEnvironment,preferredEnvironment.hasPrefix("/"),
           let file=virtualServer(in:URL(fileURLWithPath:preferredEnvironment,isDirectory:true)) {match(file)}
        if result.count<types.count {
            for bin in serverBins(environment,userHome) {
                if Task.isCancelled {return [:]}
                if let file=server(in:bin) {match(file)}
                if result.count==types.count {break}
            }
        }
        return result
    }

    // Use the same checks for discovery and launch, including partially downloaded snapshots.
    static func validatedSize(in folder:URL,config:Object)throws->Int64 {
        guard let type=config["model_type"] as? String,
              type.range(of:#"\A[a-zA-Z0-9_][a-zA-Z0-9_-]{0,127}\z"#,options:.regularExpression) != nil else {
            throw Issue("无法读取 MLX 配置 请检查模型目录")
        }
        func size(_ name:String)->Int64 {
            let url=folder.appendingPathComponent(name)
            return fm.isReadableFile(atPath:url.path) ? regularSize(url) ?? 0:0
        }
        guard size("tokenizer.json")>0 || size("tokenizer.model")>0 else {
            throw Issue("缺少分词器，请补齐模型目录中的文件。")
        }
        guard config["model_file"] as? String == nil else {
            throw Issue("此架构需要自定义代码，请换用兼容模型。")
        }
        let files=try? fm.contentsOfDirectory(atPath:folder.path)
        let shards=Set((files ?? []).filter{$0.hasPrefix("model") && $0.hasSuffix(".safetensors")})
        let invalid=Issue("MLX 权重索引无效或分卷不全。")
        let index="model.safetensors.index.json"
        if files?.contains(index)==true {
            guard let weights=dict(folder.appendingPathComponent(index))?["weight_map"] as? [String:String],
                  !weights.isEmpty,Set(weights.values)==shards else{throw invalid}
        }else if let first=shards.first(where:{$0.range(of:#"-\d{5}-of-\d{5}\.safetensors$"#,options:.regularExpression) != nil}) {
            let suffix="-00001-of-00001.safetensors"
            let prefix=String(first.dropLast(suffix.count))
            for part in 1...shards.count {
                let name=prefix+String(format:"-%05d-of-%05d.safetensors",part,shards.count)
                guard shards.contains(name) else{throw invalid}
            }
        }
        guard !shards.isEmpty else{throw Issue("缺少 MLX 权重，请检查模型目录。")}
        var total:Int64=0
        for shard in shards {
            try Task.checkCancellation()
            let bytes=size(shard)
            guard bytes>0,bytes<=Int64.max-total else{throw invalid}
            total+=bytes
        }
        return total
    }

    static func resolve(_ model:LocalModel,preferredEnvironment:String?=nil,
                        environment:[String:String]=ProcessInfo.processInfo.environment,userHome:URL=home) throws -> URL {
        let folder=URL(fileURLWithPath:model.path,isDirectory:true)
        guard model.path.hasPrefix("/"),let config=dict(folder.appendingPathComponent("config.json")),
              let type=config["model_type"] as? String else {
            throw Issue("无法读取 MLX 配置，请检查模型目录。")
        }
        _=try validatedSize(in:folder,config:config)
        guard let engine=engines(for:[type],preferredEnvironment:preferredEnvironment,
                                 environment:environment,userHome:userHome)[type] else {
            throw Issue("未找到支持此架构的 MLX 引擎。")
        }
        return engine
    }
}
