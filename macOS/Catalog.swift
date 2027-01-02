import Foundation
import CryptoKit
import CoreServices
import SQLite3
typealias Object = [String:Any]
let home = FileManager.default.homeDirectoryForCurrentUser
let fm = FileManager.default
// stat follows Hugging Face snapshot links and excludes directories, devices and FIFOs.
private func regularInfo(_ file:URL)->stat? {
    var info=stat()
    guard stat(file.path,&info)==0,info.st_mode & S_IFMT == S_IFREG else{return nil}
    return info
}
func regularSize(_ file:URL)->Int64? {regularInfo(file)?.st_size}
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
    let allowsFallback:Bool
    init(_ text:String,allowsFallback:Bool=true){message=text;self.allowsFallback=allowsFallback}
    var errorDescription:String? {message}
}
enum Backend:String,Codable {
    case mistralrs="mistral.rs"
    case ollama="Ollama",external="Ollama 服务",gguf="GGUF",mlx="MLX",studio="LM Studio",compatible="本机 API",image="Image"
    case strata="Strata",polyStrata="PolyStrata",projectMaya="ProjectMaya",inferSSD="InferSSD",basalt="Basalt",splash="Splash"
}
enum APIEngine:String,Codable {
    case llama="llama.cpp",kobold="KoboldCpp",mlx="MLX-LM",vlm="MLX-VLM",vllm="vLLM",sglang="SGLang"
    case strata="Strata",polyStrata="PolyStrata",projectMaya="ProjectMaya",inferSSD="InferSSD"
    case llamafile="llamafile",mistralrs="mistral.rs",basalt="Basalt",basaltAda="Basalt-Ada",splash="Splash"
    var fileBackend:Backend? {
        switch self {
        case .llama,.llamafile:return .gguf
        case .mlx,.vlm:return .mlx
        case .mistralrs:return .mistralrs
        case .inferSSD:return .inferSSD
        default:return nil
        }
    }
    var strataFamily:Bool {self == .strata || self == .polyStrata || self == .projectMaya}
}
// A registry host may contain a port. Only the leaf has a model tag.
func ollamaAlternate(_ name:String)->String? {
    let leaf=name.split(separator:"/",omittingEmptySubsequences:false).last ?? ""
    guard !leaf.isEmpty else{return nil}
    if !leaf.contains(":") {return name+":latest"}
    return leaf.wholeMatch(of:#/[^:]+:latest/#) != nil ? String(name.dropLast(7)):nil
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
    var reasoningLevels:[String]?
    var defaultReasoningLevel:String?
    var servicePort:Int?
    var manifestPath:String?
    var manifestDigest:String?
    var separateService:Bool?
    var repository:String?
    var mlxType:String?
    var mlxClasses:[String]?
    var mlxVision:Bool?
    var mlxArchitecture:MLXRuntime.Architecture? {mlxType.map{.init(type:$0,classes:mlxClasses ?? [],vision:mlxVision==true)}}
    var apiEngine:APIEngine?
    var apiOwner:String?
    var engineLabel:APIEngine?
    var legacyAPIUsageID:String?
    var modelName:String?
    var splashDraft:String?
    var ggufArch:String?
    var ggufEmbedding:Int?
    var ggufProjector:String?
    var strataFamily:Bool {backend == .strata || backend == .polyStrata || backend == .projectMaya}
    var appleCLI:Bool {backend == .basalt || backend == .splash}
    var serviceContext:Int?
    var modelFormat:String?
    var imagePipeline:String?
    var videoSizes:[String]?
    var detectedTags:[String]?
    var layerPrecisions:[String]?
    static let defaultVideoSizes=ModelRules.shared.videoSizes ?? ["512x320","704x448","768x512"]
    // Keep the original disk identity when discovery replaces a model with its live service.
    var usageID:String {diskUsageID ?? legacyAPIUsageID ?? Data(SHA256.hash(data:Data(id.utf8))).base64EncodedString()}
    // Only a manifest match can transfer context and chat between disk and a live service.
    // A size-only match can share usage counters, never a conversation.
    var localIdentity:String {
        if backend == .external,manifestDigest != nil,let repository,let diskUsageID {
            let disk=LocalModel(backend:.ollama,name:name,path:repository)
            if disk.usageID==diskUsageID {return disk.id}
        }
        return id
    }
    var contextKey:String {"ctx."+localIdentity}
    var usesServiceChats:Bool {backend == .compatible || backend == .studio}
    func replacesWeights(digest:String?,bytes:Int64)->Bool {
        if let digest,let manifestDigest {return digest != manifestDigest}
        return bytes>0 && size>0 && bytes != size
    }
    var conversationID:String {
        if let manifestDigest {return localIdentity+"|"+manifestDigest}
        if (usesServiceChats || backend == .external) && size>0 {return id+"|bytes:\(size)"}
        return id
    }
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
}

enum Catalog {
    static let inferSSDArchitectures=Set(ModelRules.shared.inferSSDArchitectures ?? [])
    private static let maxFolderDepth=9
    private static let skippedFolders:Set<String>=["blobs","node_modules","venv"]
    private static func manifestDigest(_ data:Data)->String {
        SHA256.hash(data:data).map{String(format:"%02x",$0)}.joined()
    }
    static func manifestDigest(_ url:URL)->String? {jsonData(url).map(manifestDigest)}
    private static func blob(_ layer:Object?,in root:URL)->URL? {
        guard let digest=layer?["digest"] as? String,
              digest.range(of:"^sha256:[0-9a-fA-F]{64}$",options:.regularExpression) != nil else{return nil}
        return root.appendingPathComponent("blobs/"+digest.replacingOccurrences(of:":",with:"-"))
    }
    // Share only weight metadata between aliases in one repository scan. A launch always reopens the file.
    private struct OllamaHeaders {
        private var parsed:[URL:(stat,LocalModel)]=[:]
        mutating func metadata(_ file:URL,_ info:stat)->LocalModel? {
            if let (old,cached)=parsed[file],old.st_dev==info.st_dev,old.st_ino==info.st_ino,old.st_size==info.st_size,
               old.st_ctimespec.tv_sec==info.st_ctimespec.tv_sec,old.st_ctimespec.tv_nsec==info.st_ctimespec.tv_nsec {
                return cached
            }
            var meta=LocalModel(backend:.ollama,name:""),offsets=GGUFOffsets()
            guard ggufHeader(file,size:info.st_size,inspect:{data in
                meta=LocalModel(backend:.ollama,name:"")
                return parseGGUF(data,size:info.st_size,into:&meta,offsets:&offsets)
            }) != nil else{return nil}
            if parsed.count<256,(meta.ggufArch?.utf8.count ?? 0)<=256 {parsed[file]=(info,meta)}
            return meta
        }
    }
    private static func manifestSize(_ manifest:Object,root:URL,model:inout LocalModel,headers:inout OllamaHeaders)->Int64? {
        guard var parts=manifest["layers"] as? [Object],!parts.isEmpty,parts.count<=20000 else{return nil}
        let gguf=parts.firstIndex{$0["mediaType"] as? String=="application/vnd.ollama.image.model"} ?? parts.firstIndex{
            guard let name=($0["name"] as? String)?.lowercased() else{return false}
            return name.hasSuffix(".gguf") && !auxiliaryGGUF(name)
        }
        if gguf==nil && !parts.contains(where:{
            $0["mediaType"] as? String=="application/vnd.ollama.image.tensor" || ($0["name"] as? String)?.hasSuffix(".safetensors")==true
        }) {return nil}
        // /api/tags includes config in the size.
        if let config=manifest["config"] as? Object {parts.append(config)}
        var total:Int64=0
        for (index,part) in parts.enumerated() {
            if Task.isCancelled {return nil}
            guard let file=blob(part,in:root),let info=regularInfo(file),fm.isReadableFile(atPath:file.path) else{return nil}
            let bytes=info.st_size
            guard bytes>0,bytes<=Int64.max-total else{return nil}
            if let expected=part["size"] as? Int64,expected != bytes {return nil}
            if index==gguf {
                guard let meta=headers.metadata(file,info) else{return nil}
                model.ggufArch=meta.ggufArch
                model.modelFormat="GGUF"
                model.detectedTags=meta.detectedTags
                if LocalModel.quantization(model.name)==nil {model.notes=meta.notes}
                model.maxContext=meta.maxContext
                model.capabilities=meta.capabilities
                model.reasoningLevels=meta.reasoningLevels
                model.defaultReasoningLevel=meta.defaultReasoningLevel
            }
            total+=bytes
        }
        return total
    }
    static func verifiedManifest(_ url:URL,root:URL,digest:String)->Bool {
        guard let data=jsonData(url),manifestDigest(data)==digest,
              let manifest=(try? JSONSerialization.jsonObject(with:data)) as? Object else{return false}
        var check=LocalModel(backend:.ollama,name:"")
        var headers=OllamaHeaders()
        return manifestSize(manifest,root:root,model:&check,headers:&headers) != nil
    }
    // Accept booleans and {enabled: ...}. Foundation also bridges 0/1 to Bool.
    static func capabilityFlag(_ value:Any?)->Bool? {
        let flag=(value as? Object)?["enabled"] ?? value
        guard let n=flag as? NSNumber,CFGetTypeID(n)==CFBooleanGetTypeID() else{return nil}
        return n.boolValue
    }
    // Inspect only the default and tool templates. Never execute user-supplied Jinja.
    static func chatTemplate(_ value:Any?,includeTools:Bool=true)->String? {
        if let text=value as? String {return text.contains(where:{!$0.isWhitespace}) ? text:nil}
        var choices=value as? Object ?? [:]
        if let rows=value as? [Any] {
            for case let row as Object in rows.prefix(16) {
                if let name=row["name"] as? String {choices[name]=row["template"]}
            }
        }
        let names=includeTools ? ["default","tool_use"]:["default"]
        let text=names.compactMap{choices[$0] as? String}.joined(separator:"\n")
        return text.contains(where:{!$0.isWhitespace}) ? text:nil
    }
    private static func metadataTemplate(_ info:Object)->String? {
        let raw=info["chat_template"] ?? (info["model_info"] as? Object)?["tokenizer.chat_template"] ?? info["tokenizer.chat_template"]
        guard let text=chatTemplate(raw) else{return nil}
        guard text.contains("{#") else{return text}
        var result="",rest=text[...]
        while let start=rest.range(of:"{#") {
            result+=rest[..<start.lowerBound]
            guard let end=rest[start.upperBound...].range(of:"#}") else{return result}
            rest=rest[end.upperBound...]
        }
        return result+rest
    }
    static let reasoningOrder=["none","on","minimal","low","medium","high","xhigh","max"]
    private static func reasoningValue(_ value:Any)->String? {
        if value is NSNumber,let enabled=capabilityFlag(value) {return enabled ? "on":"none"}
        guard let raw=value as? String else{return nil}
        let name=raw.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        return name=="off" ? "none":name
    }
    // A default value or a generic "thinking" flag does not describe available levels.
    // Keep an explicitly empty declaration distinct from missing /api/tags metadata.
    static func reasoningLevels(_ info:Object)->[String]? {
        let caps=normalizedCapabilities(info)
        if capabilityFlag(caps["reasoning"])==false ||
           (capabilityFlag(caps["reasoning"]) != true && (capabilityFlag(caps["thinking"])==false || capabilityFlag(caps["reasoning_effort"])==false)) ||
           capabilityFlag(info["supports_reasoning"])==false || capabilityFlag(info["supports_thinking"])==false {return []}
        func ordered(_ values:[Any])->[String] {
            let declared=Set(values.prefix(32).compactMap(reasoningValue))
            if declared==["none"] {return []}
            return reasoningOrder.filter(declared.contains)
        }
        // Ollama /api/show can mix booleans and named strengths. [false] means unsupported.
        if let options=(info["thinking"] as? Object)?["values"] as? [Any] {return ordered(options)}
        for scope in [info,caps,info["model_info"] as? Object,info["text_config"] as? Object].compactMap({$0}) {
            let reasoning=scope["reasoning"] as? Object ?? [:]
            if capabilityFlag(reasoning["supported"])==false {return []}
            if let values=reasoning["supported_efforts"] as? [String],!values.isEmpty {return ordered(values)}
            // Splash reports only prompt-distinct strengths. A separate off switch
            // can exist even if all enabled strengths render an identical prompt.
            if let efforts=reasoning["efforts"] as? [String],capabilityFlag(reasoning["off"])==true {
                return efforts.isEmpty ? ["none","on"]:ordered(["none"]+efforts)
            }
            let fields=["supported_reasoning_efforts","reasoning_effort_levels","reasoning_levels","reasoning_efforts","reasoning_effort"]
            let nested=["allowed_options","settings","levels","efforts","effort","values","options"]
            for value in fields.compactMap({scope[$0]}) + nested.compactMap({reasoning[$0]}) {
                let spec=value as? Object
                if let values=(spec?["enum"] ?? spec?["values"] ?? spec?["levels"] ?? value) as? [String] {
                    return values.isEmpty && capabilityFlag(reasoning["thinks"])==true ? ["on"]:ordered(values)
                }
            }
        }
        let template=metadataTemplate(info) ?? ""
        // Match literal Jinja lists only, never execute a model's template.
        if let match=template.firstMatch(of:#/\breasoning_effort\s+(?:not\s+)?in\s*[\[(]([^\])]{1,256})[\])]/#) {
            let choices=match.1.split(separator:",").compactMap { part -> String? in
                guard let token=part.wholeMatch(of:#/\s*['"]([A-Za-z]+)['"]\s*/#) else{return nil}
                return String(token.1)
            }
            if !choices.isEmpty {return ordered(choices)}
        }
        if template.contains(#/\benable_thinking\b/#) || (info["supported_parameters"] as? [String])?.contains("enable_thinking")==true {
            return ["none","on"]
        }
        return nil
    }
    static func defaultReasoningLevel(_ info:Object,levels:[String]?)->String? {
        guard let levels,!levels.isEmpty else{return nil}
        func supported(_ value:Any)->String? {
            guard let level=reasoningValue(value) else{return nil}
            return levels.contains(level) ? level:nil
        }
        if let value=(info["thinking"] as? Object)?["default"] {return supported(value)}
        for scope in [info,normalizedCapabilities(info),info["model_info"] as? Object,info["text_config"] as? Object].compactMap({$0}) {
            let reasoning=scope["reasoning"] as? Object ?? [:]
            for value in [scope["default_reasoning_effort"],scope["reasoning_effort_default"],scope["reasoning_effort"],
                          reasoning["default"],reasoning["default_effort"],reasoning["effort"]] {
                if let raw=(value as? Object)?["default"] as? String ?? value as? String {return supported(raw)}
            }
            if let thinks=capabilityFlag(reasoning["thinks"]) {return supported(thinks ? "on":"none")}
        }
        guard let template=metadataTemplate(info) else{return nil}
        if let match=template.firstMatch(of:#/\breasoning_effort\s*(?:\|\s*default\s*\(|if\s+reasoning_effort\s+is\s+not\s+none\s+else)\s*['"]([A-Za-z]+)['"]/#) {
            return supported(String(match.1))
        }
        if let match=template.firstMatch(of:#/\benable_thinking\s*\|\s*default\s*\(\s*(true|false)\s*\)/#) {
            return supported(match.1=="true" ? "on":"none")
        }
        return nil
    }
    private static func canonicalCapability(_ value:String)->String {
        value.trimmingCharacters(in:.whitespacesAndNewlines).lowercased().replacingOccurrences(of:"-",with:"_")
    }
    private static func normalizedCapabilities(_ info:Object)->Object {
        var caps=Object()
        for (key,value) in info["capabilities"] as? Object ?? [:] {
            let name=canonicalCapability(key)
            if capabilityFlag(caps[name]) != false {caps[name]=value}
        }
        return caps
    }
    static func features(_ info:Object,chatService:Bool=false)->[String]? {
        func strings(_ value:Any?)->[String] {
            (value as? [Any] ?? []).compactMap{($0 as? String).map(canonicalCapability)}.filter{!$0.isEmpty}
        }
        let caps=normalizedCapabilities(info)
        var flags=Set(strings(info["capabilities"])),disabled=Set<String>()
        if flags.isEmpty,info["type"] as? String=="llm" || (info["model_type"] as? String)?.isEmpty==false {flags.insert("completion")}
        // Omni encoders can live under the thinker. Output decoders are not chat inputs.
        let thinker=info["thinker_config"] as? Object
        for name in ["vision","audio","video"] {
            let key=name+"_config"
            if let encoder=(info[key] ?? thinker?[key]) as? Object,capabilityFlag(encoder) != false {flags.insert(name)}
        }
        if let template=metadataTemplate(info) {
            flags.insert("completion")
            if template.contains("tools") && template.contains("tool_calls") {flags.insert("tools")}
            if template.contains(#/\b(?:enable_thinking|reasoning_effort)\b/#) {flags.insert("thinking")}
        }
        for (name,value) in caps {
            if capabilityFlag(value)==true || (name=="reasoning" && (value as? Object).map({$0["enabled"]==nil})==true) {
                flags.insert(name)
            }
        }
        // Only capability-bearing parameters imply support. Never display arbitrary API options.
        let params=strings(info["supported_parameters"])
        if capabilityFlag(info["supports_reasoning"])==true || capabilityFlag(info["supports_thinking"])==true {flags.insert("thinking")}
        let media:Set<String>=["视觉","音频","视频"]
        for pair in ModelRules.shared.capabilities {
            let key=pair[0],label=pair[1]
            if media.contains(label) {
                if key.hasPrefix("supports_"),let enabled=capabilityFlag(info[key]) {
                    if enabled {flags.insert(key)} else {disabled.insert(label)}
                }
            } else if label=="工具" || label=="思考" {
                if params.contains(key) {flags.insert(key)}
            } else {continue}
            if capabilityFlag(caps[key])==false {disabled.insert(label)}
        }
        // A direct provider declaration takes precedence over a legacy alias.
        if capabilityFlag(caps["tools"])==true {disabled.remove("工具")}
        if capabilityFlag(caps["reasoning"])==true {disabled.remove("思考")}
        if capabilityFlag(info["supports_reasoning"])==false || capabilityFlag(info["supports_thinking"])==false {
            disabled.insert("思考")
        }
        let input=[info["input_modalities"],(info["architecture"] as? Object)?["input_modalities"],
                   (info["modalities"] as? Object)?["input"],caps["input"]]
        let declared=input.lazy.map(strings).first{!$0.isEmpty}
        let inputs=declared ?? strings(info["modalities"])
        // A reference image for edits does not imply that chat can read images.
        if !flags.isDisjoint(with:["image_edit","image_editing","image_to_image","image_to_video","video_generation"]),
           !ModelRules.shared.capabilities.contains(where:{$0[1]=="视觉" && $0[0] != "image" && flags.contains($0[0])}) {
            disabled.insert("视觉")
        }
        flags.formUnion(inputs)
        flags.subtract(["image_edit","image_editing","image_to_image","image_to_video","image_generation","video_generation","audio_generation"])
        if capabilityFlag(info["language_model_only"])==true {disabled.formUnion(media)}
        if declared?.contains("text")==true {
            let allowed=ModelRules.shared.capabilities.filter{inputs.contains($0[0])}.map{$0[1]}
            disabled.formUnion(media.subtracting(allowed))
        }
        // Explicit limits must not be mistaken for omitted service metadata and filled from cache.
        if chatService && !disabled.isEmpty {flags.insert("text")}
        var labels=[String]()
        for pair in ModelRules.shared.capabilities where flags.remove(pair[0]) != nil && !disabled.contains(pair[1]) && !labels.contains(pair[1]) {
            labels.append(pair[1])
        }
        for flag in flags.sorted() where flag.range(of:#"^[a-z][a-z0-9_-]{0,31}$"#,options:.regularExpression) != nil {
            if !ModelRules.technical(flag) {labels.append(flag)}
        }
        return labels.isEmpty ? nil:labels
    }

    static func contextLimit(_ info:Object?)->Int? {
        guard let info else{return nil}
        let arch=info["general.architecture"] as? String
        let excluded=ModelRules.shared.nonTextContextPrefixes
        if let arch,!excluded.contains(arch.lowercased()),let limit=tokenLimit([info[arch+".context_length"]]) {return limit}
        func fields(_ config:Object)->Int? {
            let meta=config["meta"] as? Object
            return tokenLimit(ModelRules.shared.contextFields.map {key in
                key=="meta.n_ctx_train" ? meta?["n_ctx_train"]:config[key]
            })
        }
        for text in ModelRules.textConfigs(info) {
            if let limit=fields(text) {return limit}
        }
        if arch==nil {
            let keys=info.keys.filter{$0.hasSuffix(".context_length") && $0.split(separator:".").count==2}
            if keys.count==1,!excluded.contains(keys[0].dropLast(".context_length".count).lowercased()),
               let limit=tokenLimit([info[keys[0]]]) {return limit}
        }
        return fields(info)
    }
    static func tokenLimit(_ values:[Any?])->Int? {
        for value in values {
            if let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
               let count=Int(exactly:n),count>0,count<=Int32.max {return count}
        }
        return nil
    }
    // general.file_type uses llama_ftype. Prefer more specific file tags such as UD-Q4_K_XL.
    private static let ggufTypes=ModelRules.shared.ggufTypes
    // ggml_type is per tensor. Quantized blocks include their scales and zero points.
    private static let ggmlBlocks:[UInt32:(elements:UInt64,bytes:UInt64)]=[
        0:(1,4),1:(1,2),2:(32,18),3:(32,20),6:(32,22),7:(32,24),8:(32,34),9:(32,36),
        10:(256,84),11:(256,110),12:(256,144),13:(256,176),14:(256,210),15:(256,292),
        24:(1,1),25:(1,2),26:(1,4),27:(1,8),28:(1,8),30:(1,2)]
    // A long string array may span several reads. Offsets belong only to a single append-only prefix.
    private typealias GGUFOffsets=[Int:(index:UInt64,offset:Int)]
    // Read a bounded prefix only. Skip metadata by GGUF type, never search arbitrary tokenizer strings.
    static func readGGUF(_ data:Data,size:Int64,into model:inout LocalModel,part:Int=0,total:Int=1,projectorFor target:LocalModel?=nil)->Bool {
        var offsets=GGUFOffsets()
        return parseGGUF(data,size:size,into:&model,part:part,total:total,projectorFor:target,offsets:&offsets) ?? true
    }
    // nil requests more bytes only when metadata crosses the first volume's current prefix.
    private static func parseGGUF(_ data:Data,size:Int64,into model:inout LocalModel,part:Int=0,total:Int=1,
                                  projectorFor target:LocalModel?=nil,offsets:inout GGUFOffsets)->Bool? {
        data.withUnsafeBytes { bytes -> Bool? in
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
                  let tensors=read(UInt64.self),let count=read(UInt64.self),count>0 else{return false}
            // Tokenizer metadata can extend past the bounded prefix of a valid file.
            let partial=target==nil && tensors>0 && data.count>=headerLimit(part) && size>data.count
            let incomplete:Bool?=partial && part==0 && data.count<maxMetadataBytes ? nil:partial
            var projectorType:String?,projection:Int?
            let widths=[1,1,2,2,4,4,4,1,0,0,8,8,8]
            var alignment=32
            var contextKey:String?,embeddingKey:String?
            var earlyLimits=[String:Int]()
            var hasIndex=false,hasTotal=false
            for _ in 0..<count {
                guard let key=string(),var type=read(UInt32.self) else{return incomplete}
                if key=="split.no" || key=="split.count" {
                    let value:UInt64?
                    switch type {
                    case 0,1:value=read(UInt8.self).map(UInt64.init)
                    case 2,3:value=read(UInt16.self).map(UInt64.init)
                    case 4,5:value=read(UInt32.self).map(UInt64.init)
                    case 10,11:value=read(UInt64.self)
                    default:return false
                    }
                    if key=="split.no" {
                        guard !hasIndex,value==UInt64(part) else{return false}
                        hasIndex=true
                    }else{
                        // A merged single file can retain split.count=0.
                        guard !hasTotal,value==UInt64(total) || (total==1 && value==0) else{return false}
                        hasTotal=true
                    }
                    continue
                }
                if key=="general.alignment",type==4 {
                    guard let value=read(UInt32.self) else{return incomplete}
                    guard value>0 else{return false}
                    alignment=Int(value)
                    continue
                }
                if key=="general.file_type",type==4,part==0,model.backend == .gguf || model.backend == .ollama {
                    guard let index=read(UInt32.self) else{return incomplete}
                    if index<ggufTypes.count,let tag=ggufTypes[Int(index)],model.notes.isEmpty,
                       LocalModel.quantization(model.name)==nil {model.notes=[tag]}
                    continue
                }
                if key=="general.name",type==8,part==0,model.backend == .gguf || model.backend == .ollama {
                    guard let raw=string() else{return incomplete}
                    let title=raw.trimmingCharacters(in:.whitespacesAndNewlines)
                    guard !title.isEmpty,title.count<=256 else{continue}
                    // Generic filenames and Ollama blob hashes can hide a dedicated embedding or reranking model.
                    guard !nonChatName(title) else{return false}
                    guard model.backend == .gguf else{continue}
                    let size=#"(?i)(?:^|[\s_:-])\d+(?:\.\d+)?[bm](?=$|[\s_:-])"#
                    if title.rangeOfCharacter(from:.controlCharacters)==nil,
                       !title.contains("\u{FFFD}"),!ModelRules.isEngineName(title),
                       title.range(of:#"(?i)^(?:trunk\d*|model|unknown|gguf)$"#,options:.regularExpression)==nil,
                       model.name.range(of:size,options:.regularExpression)==nil || title.range(of:size,options:.regularExpression) != nil {
                        model.modelName=title
                    }
                    continue
                }
                if target != nil {
                    if key=="clip.projector_type" || key=="clip.vision.projector_type" {
                        guard type==8,let value=string(),projectorType==nil || projectorType==value else{return false}
                        projectorType=value
                        continue
                    }
                    if key=="clip.has_vision_encoder" {
                        guard type==7,read(UInt8.self)==1 else{return false}
                        continue
                    }
                    if key=="clip.vision.projection_dim" {
                        guard type==4 || type==5,let dim=read(UInt32.self),dim>0,dim<=Int32.max,projection==nil else{return false}
                        projection=Int(dim)
                        continue
                    }
                }
                if key=="general.architecture",type==8 {
                    guard let arch=string() else{return incomplete}
                    guard !arch.isEmpty,contextKey==nil,
                          part==0 || model.ggufArch==nil || model.ggufArch==arch,
                          (arch.lowercased()=="clip") == (target != nil),
                          !["bert","nomic-bert","nomic-bert-moe","modernbert","jina-bert","roberta","t5encoder","wavtokenizer-dec"].contains(arch.lowercased()) else{return false}
                    if part==0 {model.ggufArch=arch}
                    contextKey=arch+".context_length"
                    embeddingKey=arch+".embedding_length"
                    if let limit=earlyLimits[arch+".context_length"] {model.maxContext=limit}
                    if let dim=earlyLimits[arch+".embedding_length"] {model.ggufEmbedding=dim}
                    continue
                }
                if key=="general.type",type==8 {
                    guard let kind=string() else{return incomplete}
                    guard kind != "adapter",kind != "imatrix" else{return false}
                    continue
                }
                if key.hasSuffix(".context_length") || key.hasSuffix(".embedding_length"),key.split(separator:".").count==2,
                   contextKey==nil || key==contextKey || key==embeddingKey,[4,5,10,11].contains(type) {
                    let n=type<10 ? read(UInt32.self).map(UInt64.init):read(UInt64.self)
                    guard let n else{return incomplete}
                    guard n>0,n<=Int32.max else{
                        if key.hasSuffix(".embedding_length") {continue}
                        return partial
                    }
                    // GGUF metadata has no ordering guarantee. Wait for the primary architecture.
                    if contextKey==nil {earlyLimits[key]=Int(n)}
                    else if key==embeddingKey {model.ggufEmbedding=Int(n)}
                    else {model.maxContext=Int(n)}
                    continue
                }
                if key=="tokenizer.chat_template",type==8 {
                    guard let template=string() else{return incomplete}
                    if model.capabilities==nil {model.readMetadata(["chat_template":template])}
                    else if model.reasoningLevels==nil {
                        let metadata:Object=["chat_template":template]
                        model.reasoningLevels=reasoningLevels(metadata)
                        model.defaultReasoningLevel=defaultReasoningLevel(metadata,levels:model.reasoningLevels)
                    }
                    continue
                }
                var length:UInt64=1
                if type==9 {
                    guard let element=read(UInt32.self),let n=read(UInt64.self) else{return incomplete}
                    type=element;length=n
                }
                guard type<widths.count,type != 9 else{return false}
                if type==8 {
                    guard length<=(size-Int64(offset))/8 else{return false}
                    let collect=part==0 && key=="general.tags"
                    var tags=[String]()
                    let start=offset
                    var index:UInt64=0
                    if let cursor=offsets[start] {index=cursor.index;offset=cursor.offset}
                    while index<length && offset<=bytes.count-8 {
                        if index.isMultiple(of:16384),Task.isCancelled {return false}
                        guard let n=read(UInt64.self) else{return incomplete}
                        guard n<=size-Int64(offset) else{return false}
                        if collect,index<64,n<=32,n<=bytes.count-offset {tags.append(String(decoding:bytes[offset..<offset+Int(n)],as:UTF8.self))}
                        offset+=Int(n)
                        index+=1
                    }
                    if !collect,length>=4096,offsets.count<64 {offsets[start]=(index,offset)}
                    guard index==length,offset<=bytes.count else{return incomplete}
                    if !tags.isEmpty {model.detectTags(["tags":tags])}
                }else{
                    let width=widths[Int(type)]
                    guard length<=(size-Int64(offset))/Int64(width) else{return false}
                    guard length<=(bytes.count-offset)/width else{return incomplete}
                    offset+=Int(length)*width
                }
            }
            if let target {
                guard let arch=target.ggufArch,let projectorType,
                      ModelRules.shared.ggufVisionProjectors?[arch]==projectorType,
                      projection==nil || target.ggufEmbedding==nil || projection==target.ggufEmbedding else{return false}
            }
            // Some writers include only the split metadata after the first volume.
            if tensors==0 {return part==0 && total>1 && hasIndex && hasTotal && contextKey != nil}
            guard contextKey != nil || (part>0 && hasIndex && hasTotal) else{return false}
            // Offsets are relative to this shard's aligned data section. Allow gaps and out-of-order tensors.
            var end:UInt64=0
            for _ in 0..<tensors {
                guard let nameSize=read(UInt64.self),nameSize<=bytes.count-offset else{return partial}
                offset+=Int(nameSize)
                guard let rank=read(UInt32.self),rank<=(bytes.count-offset)/8 else{return partial}
                var elements:UInt64=1
                for _ in 0..<rank {
                    guard let dim=read(UInt64.self) else{return partial}
                    let (product,overflow)=elements.multipliedReportingOverflow(by:dim)
                    guard !overflow else{return false}
                    elements=product
                }
                guard let type=read(UInt32.self),let start=read(UInt64.self) else{return partial}
                guard start<=size else{return false}
                // For new or nonstandard encodings only check that the tensor starts inside the file.
                var length:UInt64=elements>0 ? 1:0
                if let block=ggmlBlocks[type],elements.isMultiple(of:block.elements) {
                    let blocks=elements/block.elements
                    guard blocks<=UInt64(size)/block.bytes else{return false}
                    length=blocks*block.bytes
                }
                end=max(end,start+length)
            }
            let dataStart=(offset+alignment-1)/alignment*alignment
            return end<=size-Int64(dataStart)
        }
    }
    private static func headerLimit(_ part:Int)->Int {part==0 ? 1024*1024 : 64*1024}
    private static let maxMetadataBytes=32*1024*1024
    static func ggufHeader(_ url:URL,size knownSize:Int64?=nil,part:Int=0,total:Int=1,
                           inspect:(Data)->Bool?={_ in true})->Data? {
        guard let size=knownSize ?? regularSize(url),size>=24,let f=try? FileHandle(forReadingFrom:url) else{return nil}
        defer {try? f.close()}
        guard var data=try? f.read(upToCount:headerLimit(part)),data.count>=24,data.starts(with:"GGUF".utf8),
              [2,3].contains(data[4]),data[5..<8].allSatisfy({$0==0}) else{return nil}
        let tensors=data.withUnsafeBytes{UInt64(littleEndian:$0.loadUnaligned(fromByteOffset:8,as:UInt64.self))}
        let fields=data.withUnsafeBytes{UInt64(littleEndian:$0.loadUnaligned(fromByteOffset:16,as:UInt64.self))}
        let bytes=UInt64(size)-24
        guard fields>0,tensors<=bytes/24,fields<=(bytes-tensors*24)/13 else{return nil}
        // gguf-split can put the vocabulary and split markers alone in the first volume.
        if tensors==0 && (part != 0 || total<=1 || size>maxMetadataBytes) {return nil}
        // A single file handle and geometric growth bound I/O even for large tokenizers.
        while !Task.isCancelled {
            if tensors>0 || size==data.count,let ok=inspect(data) {return ok ? data:nil}
            let limit=min(Int(size),maxMetadataBytes,tensors==0 ? Int(size):data.count*2)
            guard limit>data.count,let tail=try? f.read(upToCount:limit-data.count),data.count+tail.count==limit else{return nil}
            data.append(tail)
        }
        return nil
    }
    static func isRemote(_ info:Object)->Bool {
        ["remote_host","remote_model"].contains{info[$0] != nil && !(info[$0] is NSNull)}
    }
    static func ollamaCompletion(_ info:Object,listing:Bool=true,name:String?=nil)->Bool {
        let caps=info["capabilities"] as? [Any]
        if listing {
            guard supportsChat(info,name:name) else{return false}
            if caps?.isEmpty != false {return true}
        }
        return caps?.contains{($0 as? String)?.lowercased()=="completion"} ?? true
    }
    private static func isLocal(_ name:String,_ info:Object)->Bool {
        guard !isRemote(info),!name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty,
              name.rangeOfCharacter(from:.controlCharacters)==nil else{return false}
        let tag=name.lowercased()
        return !tag.hasSuffix("-cloud") && !tag.hasSuffix(":cloud") && !tag.contains(":cloud-")
    }
    static func localItem(_ url:URL)->Bool {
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
                   "ComfyUI/models/checkpoints","Documents/ComfyUI/models/checkpoints","stable-diffusion-webui/models/Stable-diffusion",
                   ".cache/llama.cpp","Library/Caches/llama.cpp","Library/Caches/huggingface/hub",
                   ".jan/models","Library/Application Support/Jan/data/models","Library/Application Support/Jan/data/llamacpp/models",
                   "Library/Application Support/nomic.ai/GPT4All"].map(relative)
        func configured(_ raw:String?)->String? {
            guard var value=raw?.trimmingCharacters(in:.whitespacesAndNewlines),!value.contains("\0") else{return nil}
            if value.count>1,value.first=="\"",value.last=="\"" {value=String(value.dropFirst().dropLast())}
            for prefix in ["~/","$HOME/","${HOME}/"] where value.hasPrefix(prefix) {
                return relative(String(value.dropFirst(prefix.count)))
            }
            return value.hasPrefix("/") && !value.hasPrefix("//") ? value:nil
        }
        func add(_ value:String?,_ suffix:String="") {
            if let location=configured(value) {paths.append(location+suffix)}
        }
        for key in ["OLLAMA_MODELS","HF_HUB_CACHE","HUGGINGFACE_HUB_CACHE","TRANSFORMERS_CACHE","LLAMA_CACHE",
                    "LLAMA_ARG_MODELS_DIR","LLAMA_ARG_MODEL","MODELSCOPE_CACHE","MFLUX_MODELS_DIR","GLIMMER_IMAGE_MODELS"] {add(env[key])}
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
        // Follow only the selected model library. Strata component directories contain helper weights.
        let xdg=configured(env["XDG_CONFIG_HOME"]) ?? relative(".config")
        let store=configured(env["STRATA_DATA_DIR"]) ?? (configured(env["XDG_DATA_HOME"]) ?? relative(".local/share"))+"/strata"
        add(store,"/Strata-data/models")
        for file in [xdg+"/strata/settings.json",store+"/app-settings.json",configured(env["STRATA_SETTINGS_FILE"])].compactMap({$0}) {
            let settings=URL(fileURLWithPath:file)
            if localItem(settings.resolvingSymlinksInPath()) {add(dict(settings)?["data_dir"] as? String,"/models")}
        }
        add(env["STRATA_DOCUMENTS_DIR"] ?? env["XDG_DOCUMENTS_DIR"],"/Strata/models")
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
                if ["strata","strata-data"].contains(name) {
                    add(url.path,"/models")
                    add(url.path,"/Strata-data/models")
                    continue
                }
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
        let filter = #"(kMDItemFSName == "*.gguf"cd || kMDItemFSName == "model_index.json"cd || kMDItemFSName == "split_model.json"cd || kMDItemFSName == "*.safetensors"cd || kMDItemFSName == "manifests" || kMDItemFSName == "manifests-v2")"#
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
            if url.pathExtension.lowercased()=="safetensors" {
                let folder=url.deletingLastPathComponent()
                if url.lastPathComponent.hasPrefix("model") {inspect(folder.appendingPathComponent("config.json"))}
                if folder.lastPathComponent=="transformer" {inspect(folder)}
            }
            inspect(url)
        }
    }
    private static func strataPart(_ path:String)->Bool {
        path.lowercased().range(of:#"/(?:prepared/[^/]+/trunk\d+|mtp/mtp-q2_0|qwen4-35b-a3b-ple-q(?:4|8_0)|metal/(compact|balanced|ultra)/\1)\.gguf$"#,options:.regularExpression) != nil
    }
    private static let nonChatPattern=ModelRules.shared.nonChatNames.flatMap{
        try? NSRegularExpression(pattern:"^(?:"+$0.joined(separator:"|")+")(?:$|[-_.: @])",options:.caseInsensitive)
    }
    private static let ggufAuxiliary=ModelRules.shared.ggufAuxiliaryPattern.flatMap{
        try? NSRegularExpression(pattern:$0,options:.caseInsensitive)
    }
    // A Hugging Face snapshot ends in a revision hash, not the repository's model name.
    private static func modelLeaf(_ path:String)->String {
        let parts=path.split(whereSeparator:{$0=="/" || $0=="\\"})
        if parts.count>=3,parts[parts.count-2]=="snapshots",parts[parts.count-3].hasPrefix("models--") {
            return String(parts[parts.count-3]).components(separatedBy:"--").last ?? ""
        }
        return String(parts.last ?? "")
    }
    // A hybrid model can override a name hint, but a projector or draft is never a standalone model.
    static func nonChatName(_ path:String,hasChat:Bool=false)->Bool {
        var name=modelLeaf(path).trimmingCharacters(in:.whitespacesAndNewlines).replacingOccurrences(of:" ",with:"-")
        // Only remove standard file tags for this check. Custom aliases and the wire ID stay intact.
        if let tag=name.wholeMatch(of:#/(?i)(.+\.gguf)(?::latest|[:@]([^:@]+))/#),
           tag.2==nil || tag.2.flatMap({LocalModel.quantization(String($0),exact:true)}) != nil {
            name=String(tag.1)
        }
        let range=NSRange(name.startIndex...,in:name)
        return ggufAuxiliary?.firstMatch(in:name,range:range) != nil || (!hasChat && nonChatPattern?.firstMatch(in:name,range:range) != nil)
    }
    private static func auxiliaryGGUF(_ path:String)->Bool {
        strataPart(path) || nonChatName(path)
    }
    // A scan shares directory listings only. At launch both the target and the projector are reopened.
    final class Projectors {
        private var listings=[String:[String]]()
        private func files(_ root:URL)->[String] {
            if let cached=listings[root.path] {return cached}
            let files=(try? fm.contentsOfDirectory(atPath:root.path))?.filter{
                !$0.hasPrefix(".") && $0.lowercased().hasSuffix(".gguf")
            } ?? []
            if listings.count<64 && files.count<=4096 {listings[root.path]=files}
            return files
        }
        private func match(_ model:LocalModel)->String? {
            guard let arch=model.ggufArch,ModelRules.shared.ggufVisionProjectors?[arch] != nil else{return nil}
            let file=URL(fileURLWithPath:model.path),folder=file.deletingLastPathComponent()
            var roots=[folder]
            if LocalModel.quantization(folder.lastPathComponent,exact:true) != nil {
                roots.append(folder.deletingLastPathComponent())
            }
            func stem(_ name:String)->String {
                name.lowercased().replacingOccurrences(of:#"(?:-\d{5}-of-\d{5})?\.gguf$"#,with:"",options:.regularExpression)
            }
            let base=stem(file.lastPathComponent)
            for root in roots {
                let all=files(root)
                let candidates=all.filter{$0.lowercased().contains("mmproj")}
                if candidates.isEmpty {continue}
                guard candidates.count<=16 else{return nil}
                // A generic projector beside unrelated weights does not identify its target.
                let mixed=all.contains{!auxiliaryGGUF($0) && stem($0) != base}
                var named=Set<String>(),generic=Set<String>()
                for name in candidates {
                    if Task.isCancelled {return nil}
                    let hint=stem(name).replacingOccurrences(of:#"(?:^|[._ -])mmproj(?=$|[._ -])"#,with:"-",options:.regularExpression)
                        .replacingOccurrences(of:#"[._ -](?:bf16|fp?16|fp?32|q[458]_[01])$"#,with:"",options:.regularExpression)
                        .trimmingCharacters(in:CharacterSet(charactersIn:"._ -"))
                    guard hint.isEmpty ? !mixed : (base==hint || base.hasPrefix(hint+"-") || base.hasPrefix(hint+"_")) else{continue}
                    let url=root.appendingPathComponent(name).resolvingSymlinksInPath()
                    var meta=LocalModel(backend:.gguf,name:name)
                    guard localItem(url),let bytes=regularSize(url),let header=ggufHeader(url,size:bytes),
                          readGGUF(header,size:bytes,into:&meta,projectorFor:model) else{continue}
                    if hint.isEmpty {generic.insert(url.path)} else {named.insert(url.path)}
                }
                let matches=named.isEmpty ? generic:named
                return matches.count==1 ? matches.first:nil
            }
            return nil
        }
        func paired(_ model:LocalModel)->LocalModel {
            guard let path=match(model) else{return model}
            var paired=model
            paired.ggufProjector=path
            let flags=Set((model.capabilities ?? [])+["文本","视觉"])
            paired.capabilities=ModelRules.shared.capabilityOrder.filter(flags.contains)
            return paired
        }
    }
    // Lives only across one preflight and launch. Always reopen each shard and compare
    // the exact header used by the parser. Never cache a path, port or executable as trusted.
    final class SwitchHeaders {
        fileprivate struct Key:Hashable {
            let path:String
            let size:Int64
            let digest:SHA256.Digest
        }
        fileprivate var gguf=[Int:(path:String,size:Int64,total:Int,header:Data,metadata:LocalModel)]()
        fileprivate var tensors=[Key:(names:Set<String>,plain:Bool)]()
        fileprivate var remaining=16*1024*1024
    }
    static func inspectedGGUF(_ model:LocalModel,headers:SwitchHeaders?=nil)->LocalModel? {
        try? checkedGGUF(model,headers:headers)
    }
    static func checkedGGUF(_ model:LocalModel,headers:SwitchHeaders?=nil)throws->LocalModel? {
        guard model.backend == .gguf,model.path.hasPrefix("/") else{return nil}
        let u=URL(fileURLWithPath:model.path)
        let name=u.deletingPathExtension().lastPathComponent
        guard !name.isEmpty,!auxiliaryGGUF(u.path) else{return nil}
        var total=1,prefix=name
        if let match=name.range(of:#"-\d{5}-of-\d{5}$"#,options:.regularExpression) {
            guard name[match].hasPrefix("-00001-of-"),let count=Int(name.suffix(5)),(1...512).contains(count) else{return nil}
            total=count
            prefix=String(name[..<match.lowerBound])
        }
        var fresh=LocalModel(backend:.gguf,name:model.name,path:model.path)
        if !prefix.isEmpty,prefix != name {fresh.modelName=prefix}
        var volumes=Set<String>()
        for part in 0..<total {
            if Task.isCancelled {return nil}
            let file=part==0 ? u:u.deletingLastPathComponent().appendingPathComponent(
                prefix+String(format:"-%05d-of-%05d.",part+1,total)+u.pathExtension)
            let real=file.resolvingSymlinksInPath()
            guard volumes.insert(real.path).inserted,!auxiliaryGGUF(real.path) else{return nil}
            guard localItem(real),let bytes=regularSize(real) else{
                // Only a confirmed missing local shard is eligible for automatic retry.
                var info=stat()
                if localItem(real.deletingLastPathComponent()),stat(real.path,&info) != 0,errno==ENOENT {
                    throw Issue("GGUF 文件异常，请刷新模型列表。")
                }
                return nil
            }
            guard bytes<=Int64.max-fresh.size else{return nil}
            let previous=headers?.gguf[part]
            var offsets=GGUFOffsets()
            let header=ggufHeader(real,size:bytes,part:part,total:total) {data in
                if let previous,previous.path==real.path,previous.size==bytes,previous.total==total,
                   previous.metadata.id==fresh.id,part==0 || previous.metadata.ggufArch==fresh.ggufArch {
                    if data.count<previous.header.count {return nil}
                    if previous.header==data {
                        if part==0 {fresh=previous.metadata}
                        return true
                    }
                }
                var check=fresh
                let result=parseGGUF(data,size:bytes,into:&check,part:part,total:total,offsets:&offsets)
                if result==true,part==0 {fresh=check}
                return result
            }
            guard let header else{return nil}
            if let headers,previous==nil,header.count<=headers.remaining {
                headers.gguf[part]=(real.path,bytes,total,header,fresh)
                headers.remaining-=header.count
            }
            fresh.size+=bytes
        }
        return model.size==0 || model.size==fresh.size ? fresh:nil
    }
    static func validGGUF(_ model:LocalModel)->Bool {
        inspectedGGUF(model) != nil
    }
    static func inspectedMLX(_ dir:URL,headers:SwitchHeaders?=nil)->LocalModel? {
        inspectedSnapshot(dir,mistral:nil,headers:headers)?.mlx
    }
    static func templateFile(in dir:URL,name:String="chat_template.jinja")->String? {
        let file=dir.appendingPathComponent(name).resolvingSymlinksInPath()
        guard localItem(file),let size=regularSize(file),size>0,size<=4*1024*1024 else{return nil}
        return chatTemplate(try? String(contentsOf:file,encoding:.utf8))
    }
    static func inspectedSnapshot(_ dir:URL,mistral:URL?,headers:SwitchHeaders?=nil)->(mlx:LocalModel,mistral:LocalModel?)? {
        guard localItem(dir.appendingPathComponent("config.json").resolvingSymlinksInPath()) else{return nil}
        let repo=dir.deletingLastPathComponent().lastPathComponent=="snapshots" ? dir.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent : dir.lastPathComponent
        guard let info=MLXRuntime.configuration(in:dir),let type=info["model_type"] as? String,!type.isEmpty else{return nil}
        let classes=MLXRuntime.classes(info)
        guard !MLXRuntime.Architecture(type:type,classes:classes).draftOnly else{return nil}
        guard let layout=try? MLXRuntime.validatedLayout(in:dir,config:info,headers:headers) else{return nil}
        let tag=ModelRules.quantizationLabel(info)
        let name=repo.components(separatedBy:"--").last ?? repo
        var model=LocalModel(backend:.mlx,name:name,path:dir.path,notes:tag.map{[$0]} ?? [],size:layout.size,maxContext:contextLimit(info))
        // Only accept a plain repository ID, never an absolute path or a URL from a training machine.
        if ModelRules.isEngineName(name) || name.wholeMatch(of:#/(?i)models?|weights|checkpoint|export|[a-f0-9]{32,64}/#) != nil {
            for key in ["_name_or_path","name_or_path"] {
                guard let value=info[key] as? String,
                      let match=value.wholeMatch(of:#/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/)?([A-Za-z0-9][A-Za-z0-9_.-]{0,191})/#),
                      match.1.contains(where:{$0.isLetter}),match.1.contains(where:{$0.isNumber}),
                      match.1.wholeMatch(of:#/(?i)[a-f0-9]{32,64}/#)==nil,
                      !ModelRules.isEngineName(String(match.1)) else{continue}
                model.modelName=String(match.1)
                break
            }
        }
        guard supportsChat(info,name:model.modelName ?? name) else{return nil}
        model.mlxType=type
        model.mlxClasses=classes
        model.mlxVision=layout.vision
        var meta=info
        let tokenizerFile=dir.appendingPathComponent("tokenizer_config.json").resolvingSymlinksInPath()
        let tokenizer=localItem(tokenizerFile) ? dict(tokenizerFile):nil
        // A standalone tool template only replaces its own slot, never the default prompt.
        let standalone=templateFile(in:dir)
        let tools=templateFile(in:dir,name:"chat_templates/tool_use.jinja")
        let plainTemplate=standalone ?? chatTemplate(tokenizer?["chat_template"] as? String)
        let main=standalone ?? chatTemplate(tokenizer?["chat_template"],includeTools:tools==nil)
            ?? chatTemplate(info["chat_template"],includeTools:tools==nil)
        if main != nil || tools != nil {meta["chat_template"]=[main,tools].compactMap{$0}.joined(separator:"\n")}
        model.readMetadata(meta)
        if !layout.vision {model.capabilities?.removeAll{$0=="视觉"}}
        // A template collection can describe MLX features but cannot qualify a plain mistral.rs launch.
        let variant=layout.plain ? mistral.flatMap{AppleCLI.mistralVariant(model,$0,info,tokenizer,plainTemplate)}:nil
        return (model,variant)
    }
    static func strataModel(_ profile:StrataProfile)->LocalModel {
        var flags=profile.vision ? ["文本","视觉"]:["文本"]
        if profile.reasoningLevels?.isEmpty==false {flags.append("思考")}
        return LocalModel(backend:profile.backend,name:profile.name,path:profile.file,notes:profile.quant.map{[$0]} ?? [],
                   size:profile.size,maxContext:profile.maxContext,capabilities:flags,
                   reasoningLevels:profile.reasoningLevels,defaultReasoningLevel:profile.defaultReasoningLevel,detectedTags:profile.detectedTags)
    }
    static func files(_ custom:[String],defaults:Bool=true,environment:[String:String]=ProcessInfo.processInfo.environment,
                      userHome:URL=home,useIndex:Bool=true)->[LocalModel] {
        inventory(custom,defaults:defaults,environment:environment,userHome:userHome,useIndex:useIndex).models
    }
    static func inventory(_ custom:[String],defaults:Bool,environment:[String:String],userHome:URL,useIndex:Bool)
        -> (models:[LocalModel],missingStrata:Bool) {
        var found=[LocalModel](), seen=Set<String>()
        let projectors=Projectors()
        var repositories=Set<String>()
        let infer=InferSSD.executable(environment,userHome)
        let splash=AppleCLI.executable(.splash,environment,userHome)
        let mistral=AppleCLI.executable(.mistralrs,environment,userHome)
        var drafts=[String:String]()
        func add(_ m:LocalModel){if seen.insert(m.id).inserted{found.append(m)}}
        // A prepared trunk and its companion GGUF files belong to one installation.
        // Reserve their paths even when a missing component makes the profile unusable.
        var reserved=Set<String>()
        let filters:[String?]=defaults ? [nil]:custom.map{Optional($0)}
        for folder in filters {
            let profiles=StrataProfile.catalog(environment:environment,userHome:userHome,folder:folder)
            reserved.formUnion(profiles.keys)
            for case let profile? in profiles.values {add(strataModel(profile))}
        }
        var missingStrata = !reserved.isEmpty && found.isEmpty
        for folder in filters {
            for backend in [Backend.polyStrata,.projectMaya] {
                let profiles=StrataProfile.catalog(environment:environment,userHome:userHome,folder:folder,backend:backend)
                reserved.formUnion(profiles.keys)
                for case let profile? in profiles.values {add(strataModel(profile))}
            }
        }
        func ollama(_ root:URL){
            guard repositories.insert(root.path).inserted,
                  localItem(root.appendingPathComponent("blobs").resolvingSymlinksInPath()) else{return}
            var headers=OllamaHeaders()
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
                    let configFile=blob(config)
                    let info=configFile.flatMap(dict) ?? [:]
                    var prefix=Array(parts.dropLast(2))
                    if ["registry.ollama.ai","registry.ollama.com","ollama.com"].contains(parts[0]){
                        prefix.removeFirst()
                        if prefix==["library"] {prefix=[]}
                    }
                    let tag=(prefix+[parts[parts.count-2]]).joined(separator:"/")+":"+parts.last!
                    guard isLocal(tag,info),isLocal(tag,manifest),ollamaCompletion(info,name:tag) else{continue}
                    var m=LocalModel(backend:.ollama,name:tag,path:root.path)
                    guard let bytes=manifestSize(manifest,root:root,model:&m,headers:&headers) else{continue}
                    // DFlash models have a separate draft/config.json with a different limit.
                    let main=layers.first{$0["name"] as? String=="config.json"}
                    let primary=blob(main).flatMap{$0==configFile ? info:dict($0)}
                    if (manifest["runner"] as? String)?.lowercased()=="mlx" {
                        m.modelFormat="MLX"
                        if let primary,let label=ModelRules.quantizationLabel(primary) {m.notes=[label]}
                    }
                    m.size=bytes
                    m.maxContext=contextLimit(primary) ?? contextLimit(info) ?? m.maxContext
                    m.manifestPath=url.path
                    m.manifestDigest=manifestDigest(data)
                    if let primary {m.readMetadata(primary)}
                    // The main export, never draft/hf_quant_config.json or the KV cache.
                    if let file=blob(layers.first{$0["name"] as? String=="hf_quant_config.json"}),
                       Catalog.localItem(file.resolvingSymlinksInPath()),let size=regularSize(file),size<=4*1024*1024,let cfg=dict(file) {
                        m.detectTags(cfg)
                    }
                    m.readMetadata(info)
                    add(m)
                }
            }
        }
        var visited=Set<String>()
        let media=ImageRuntime.Scan()
        func image(_ url:URL) {
            let root=url.resolvingSymlinksInPath()
            guard visited.insert("image:"+root.path).inserted else{return}
            // Use the blob for deduplication, but keep the .safetensors snapshot link for SD.cpp.
            let source=url.pathExtension.lowercased()=="safetensors" ? url:root
            if let (model,_)=ImageCatalog.inspect(source,env:environment,user:userHome,scan:media) {add(model)}
        }
        func inspect(_ u:URL){
            let dir=u.deletingLastPathComponent()
            if ["model_index.json","split_model.json","transformer-distilled.safetensors"].contains(u.lastPathComponent) {image(dir);return}
            if u.lastPathComponent=="transformer" {image(dir);return}
            if u.pathExtension.lowercased()=="safetensors" {
                if dir.lastPathComponent=="diffusion_models",u.lastPathComponent==ImageCatalog.h3Denoiser {
                    image(dir.deletingLastPathComponent())
                    return
                }
                guard !["transformer","unet","text_encoder","text_encoders","text_encoder_2","text_encoder_3","vae","loras","diffusion_models","blobs"].contains(dir.lastPathComponent),
                      !fm.fileExists(atPath:dir.appendingPathComponent("config.json").path),
                      !u.lastPathComponent.contains("-of-"), (regularSize(u) ?? 0)>=100_000_000 else{return}
                image(u)
                return
            }
            if u.lastPathComponent=="config.json" {
                let root=dir.deletingLastPathComponent()
                if ["text_encoder","text_encoder_2","text_encoder_3","transformer","vae","unet"].contains(dir.lastPathComponent),
                   fm.fileExists(atPath:root.appendingPathComponent("model_index.json").path) ||
                   fm.fileExists(atPath:root.appendingPathComponent("transformer").path) {image(root);return}
            }
            if ["manifests","manifests-v2"].contains(u.lastPathComponent) {
                ollama(u.deletingLastPathComponent().resolvingSymlinksInPath())
                return
            }
            // Preserve a snapshot's directory identity even if config.json is a link into blobs/.
            let target=u.resolvingSymlinksInPath()
            let key=u.lastPathComponent=="config.json" ? u.deletingLastPathComponent().resolvingSymlinksInPath().path:target.path
            guard !visited.contains(key),localItem(target) else{return}
            if u.pathExtension.lowercased()=="gguf" {
                guard !reserved.contains(key) else{return}
                if strataPart(key) {
                    missingStrata=true
                    return
                }
                let name=u.deletingPathExtension().lastPathComponent
                guard let model=inspectedGGUF(LocalModel(backend:.gguf,name:name,path:u.path)) else{return}
                visited.insert(key)
                add(projectors.paired(model))
                if let infer,let variant=InferSSD.variant(model,infer) {add(variant)}
            } else if u.lastPathComponent=="config.json" {
                visited.insert(key)
                let dir=u.deletingLastPathComponent()
                if splash != nil,let draft=AppleCLI.draft(in:dir) {drafts[draft]=dir.path;return}
                if let snapshot=inspectedSnapshot(dir,mistral:mistral) {
                    add(snapshot.mlx)
                    if let item=snapshot.mistral {add(item)}
                }
            }
        }
        let paths=custom+(defaults ? searchPaths(environment,userHome)+[InferSSD.models(environment,userHome)]:[])
        var roots:Set<String>=["/","/Users","/Volumes","/Applications","/Library","/private","/usr","/opt",
                               home.path,userHome.resolvingSymlinksInPath().path]
        for s in paths where s.hasPrefix("/") && !s.contains("\0") {
            if Task.isCancelled {return ([],false)}
            let source=URL(fileURLWithPath:s,isDirectory:false)
            let root=source.resolvingSymlinksInPath()
            guard roots.insert(root.path).inserted,localItem(root) else{continue}
            if ["gguf","safetensors"].contains(source.pathExtension.lowercased()) || ["config.json","model_index.json","split_model.json","manifests","manifests-v2"].contains(source.lastPathComponent) {
                inspect(source)
                continue
            }
            guard let e=fm.enumerator(at:root,includingPropertiesForKeys:[.fileSizeKey],options:[.skipsHiddenFiles,.skipsPackageDescendants]) else{continue}
            for case let u as URL in e.prefix(20000) {
                if Task.isCancelled {return ([],false)}
                if skippedFolders.contains(u.lastPathComponent) || e.level>maxFolderDepth {e.skipDescendants();continue}
                if ["manifests","manifests-v2"].contains(u.lastPathComponent) {
                    inspect(u)
                    e.skipDescendants()
                }else if ["gguf","safetensors"].contains(u.pathExtension.lowercased()) || ["config.json","model_index.json","split_model.json","transformer"].contains(u.lastPathComponent) {inspect(u)}
                else if u.pathExtension.lowercased()=="strata",!reserved.contains(u.resolvingSymlinksInPath().path) {missingStrata=true}
            }
        }
        if defaults && useIndex && !Task.isCancelled {indexedFiles(inspect)}
        let mlx=found.filter{$0.backend == .mlx}
        if !mlx.isEmpty,let basalt=AppleCLI.executable(.basalt,environment,userHome) {
            let supported=AppleCLI.supportedTypes(mlx,basalt)
            for model in mlx where supported.contains(model.mlxType ?? "") {add(AppleCLI.variant(model,.basalt))}
        }
        if let splash {
            var checked=Set<String>()
            for model in found where model.backend == .gguf || model.backend == .mlx {
                guard let family=AppleCLI.family(model) else{continue}
                if drafts[family]==nil,checked.insert(family).inserted {
                    drafts[family]=AppleCLI.cachedDraft(family,environment,userHome)
                }
                if let draft=drafts[family] {add(AppleCLI.variant(model,.splash,draft))}
            }
            if defaults {AppleCLI.installed(splash,environment,userHome).forEach(add)}
        }
        return (found,missingStrata)
    }
    static func status(_ item:Object)->String? {
        for key in ["status","state"] {
            guard let field=item[key],!(field is NSNull) else{continue}
            guard let value=((field as? Object)?["value"] ?? field) as? String else{return "unknown"}
            return value.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        }
        return nil
    }
    // mistral.rs advertises a virtual "default" in front of its real model IDs.
    // Keep a standalone default for older single-model servers.
    static func mistralRows(_ rows:[Object])->[Object] {
        let direct=rows.filter{!($0["alias_of"] is String)}
        let actual=direct.filter{$0["id"] as? String != "default"}
        return actual.isEmpty ? direct:actual
    }
    private static func canonical(_ value:String)->String {
        value.trimmingCharacters(in:.whitespacesAndNewlines).lowercased().replacingOccurrences(of:"_",with:"-")
    }
    static func supportsChat(_ item:Object,name:String?=nil,requireChatHint:Bool=false)->Bool {
        func excluded(_ value:String)->Bool {
            ModelRules.shared.nonChatTasks?.contains(canonical(value))==true
        }
        if let state=status(item),["failed","error"].contains(state) {return false}
        if ["type","task"].contains(where:{(item[$0] as? String).map(excluded)==true}) {return false}
        let outputs=[(item["architecture"] as? Object)?["output_modalities"],item["output_modalities"],
                     (item["modalities"] as? Object)?["output"],(item["capabilities"] as? Object)?["output"]]
        let output=outputs.compactMap{$0 as? [Any]}.first{!$0.isEmpty}
        if let output,!output.contains(where:{($0 as? String)?.lowercased()=="text"}) {return false}
        func chat(_ value:String)->Bool {ModelRules.shared.chatHints?.contains(canonical(value))==true}
        var active=(item["capabilities"] as? [Any])?.compactMap{$0 as? String} ?? []
        var blocked=false
        for (key,flag) in item["capabilities"] as? Object ?? [:] {
            guard let enabled=capabilityFlag(flag) else{continue}
            if enabled {active.append(key)}
            else if chat(key) {blocked=true}
        }
        if blocked && !active.contains(where:chat) {return false}
        // "text" may describe the input to a speech synthesizer. Look for an actual generation capability.
        let hints=["type","task","pipeline_tag"].compactMap{item[$0] as? String}+active
        let generates=hints.contains{chat($0) && canonical($0) != "text"}
        if !generates && ((item["pipeline_tag"] as? String).map(excluded)==true || (output==nil && active.contains(where:excluded))) {return false}
        if requireChatHint && !hints.contains(where:chat) {return false}
        let names=[name ?? item["id"] as? String,item["display_name"] as? String,item["alias_of"] as? String,item["root"] as? String]
        return !names.compactMap{$0}.contains{nonChatName($0,hasChat:generates)}
    }
    static func modelLabel(_ value:String?,limit:Int=256)->String? {
        guard let value,value.count<=limit,isLocal(value,[:]),!ModelRules.isEngineName(value),
              value.trimmingCharacters(in:.whitespacesAndNewlines).lowercased() != "default" else{return nil}
        return value
    }
    private static func byteCount(_ value:Any?)->Int64 {
        guard let n=value as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),
              let bytes=Int64(exactly:n),bytes>0 else{return 0}
        return bytes
    }
    private static func hasModelEvidence(_ item:Object)->Bool {
        for key in ["is_loaded","is_ready"] {
            if let n=item[key] as? NSNumber,CFGetTypeID(n)==CFBooleanGetTypeID(),n.boolValue {return true}
        }
        return byteCount(item["size"])>0 || byteCount(item["size_bytes"])>0
    }
    private static func modelRecord(_ item:Object,_ name:String)->Bool {
        guard name.count<=512,isLocal(name,item),item["owned_by"] as? String != "glimmer" else{return false}
        if let object=item["object"],!(object is NSNull),object as? String != "model" {return false}
        return !["type","task","pipeline_tag"].contains(where:{ key in
            guard let role=item[key] as? String else{return false}
            return ModelRules.shared.engineTasks?.contains(canonical(role))==true
        })
    }
    private static func compatibleRows(_ rows:[Object],_ engines:[Int:APIEngine])->[Object] {
        var ids=[Int:Set<String>]()
        for item in rows {
            if let port=item["servicePort"] as? Int,let id=item["id"] as? String {ids[port,default:[]].insert(id)}
        }
        var children=[String:[String]](),reachable=Set<String>(),queue=[String]()
        var candidates=[(item:Object,parent:String?)]()
        func add(_ id:String) {if reachable.insert(id).inserted {queue.append(id)}}
        for item in rows {
            guard let port=item["servicePort"] as? Int,(1024...65535).contains(port),
                  let name=item["id"] as? String,modelRecord(item,name),supportsChat(item) else{continue}
            // A runtime wire ID needs proof of a loaded model.
            if ModelRules.isEngineName(name) && (modelLabel(item["display_name"] as? String)==nil || !hasModelEvidence(item)) {continue}
            let owner=item["owned_by"] as? String ?? ""
            // Apple Basalt lists its entire cache but sends generation to the loaded model.
            if engines[port] == .basalt || owner=="basalt" {
                if item["is_loaded"] as? Bool == false {continue}
                if name.hasPrefix("claude-local/"),item["is_loaded"] as? Bool != true {continue}
            }
            let id="\(port)|"+name
            if let alias=item["alias_of"] as? String,!alias.isEmpty {
                if engines[port]?.strataFamily == true || ["strata","polystrata","projectmaya"].contains(owner) {continue}
                if ids[port]?.contains(alias)==true {
                    children["\(port)|"+alias,default:[]].append(id)
                    continue
                }
            }
            if let root=item["root"] as? String,!root.isEmpty,root != name,ids[port]?.contains(root)==true {
                if engines[port] == .splash || owner=="splash" {continue}
                if !supportsChat(item,requireChatHint:true) {
                    let parent="\(port)|"+root
                    children[parent,default:[]].append(id)
                    candidates.append((item,parent))
                    continue
                }
            }
            add(id)
            candidates.append((item,nil))
        }
        // Visit each reachable ID once. Cycles without a chat source stay hidden.
        while let id=queue.popLast() {for child in children[id] ?? [] {add(child)}}
        return candidates.compactMap{row in row.parent.map(reachable.contains)==false ? nil:row.item}
    }
    static func serviceModels(_ kind:Backend,_ listing:Object?,previous:[LocalModel]=[],engines:[Int:APIEngine]=[:],
                              scannedDigests:Set<String>=[]) -> [LocalModel] {
        let key=kind == .studio ? "key":kind == .compatible ? "id":"name"
        let prior=Dictionary(grouping:previous.filter{$0.backend==kind},by:\.name)
        var seen=Set<String>(), found=[LocalModel]()
        let rows=listing?["models"] as? [Object] ?? []
        for item in kind == .compatible ? compatibleRows(rows,engines):rows {
            let field=kind == .external && (item[key]==nil || item[key] is NSNull) ? "model":key
            guard let name=item[field] as? String,kind == .compatible || modelRecord(item,name) else{continue}
            let port=item["servicePort"] as? Int
            let explicitBytes=byteCount(item["size_bytes"])
            let bytes=kind == .studio || (kind == .compatible && explicitBytes>0) ? explicitBytes:byteCount(item["size"])
            if kind == .studio {
                guard item["type"] as? String=="llm",bytes>0 || !ModelRules.isEngineName(name),
                      supportsChat(item,name:name) else{continue}
            }
            let engineAlias=kind == .compatible && ModelRules.isEngineName(name)
            let label=modelLabel(item["display_name"] as? String)
            if kind == .external {
                guard bytes>0,ollamaCompletion(item,name:name) else{continue}
                if let state=status(item),["failed","error"].contains(state) {continue}
            }
            guard seen.insert("\(port ?? 0)|"+name).inserted else{continue}
            var model=LocalModel(backend:kind,name:name,size:bytes,maxContext:contextLimit(item),servicePort:port)
            if kind == .compatible,let port {
                model.serviceContext=tokenLimit([item["context_length"],(item["meta"] as? Object)?["n_ctx"],item["max_model_len"]])
                // Model IDs can be full paths or HF snapshot hashes. Keep the exact ID for inference.
                if name.hasPrefix("/") || name.lowercased().hasSuffix(".gguf") {
                    let title=modelLeaf(name).replacingOccurrences(of:#"(?i)(?:-\d{5}-of-\d{5})?\.gguf$"#,with:"",options:.regularExpression)
                    if !title.isEmpty {model.modelName=title}
                }
                model.apiEngine=engines[port]
                let owner=item["owned_by"] as? String ?? ""
                // Manually pinned endpoints stay bound to their port. An owner hint is for display only.
                let supported:[APIEngine]=[.polyStrata,.projectMaya,.inferSSD,.basaltAda,.mistralrs,.splash]
                if model.apiEngine==nil,owner.utf8.count<=64 {
                    let key=LocalModel.searchKey(owner)
                    model.engineLabel=key=="mistralrs" ? .mistralrs:supported.first{LocalModel.searchKey($0.rawValue)==key}
                }
                if let label,engineAlias || (model.apiEngine ?? model.engineLabel).map(supported.contains)==true {
                    model.modelName=label
                }
                if (model.apiEngine == .basalt || owner=="basalt"),item["is_loaded"] as? Bool == true {
                    if let title=modelLabel(item["display_name"] as? String,limit:512) {model.modelName=title}
                    if let active=tokenLimit([item["context_window"]]) {
                        model.serviceContext=active
                        if model.maxContext==nil {model.maxContext=active}
                    }
                }
                model.apiOwner=Data(SHA256.hash(data:Data(owner.utf8))).base64EncodedString()
            }
            if let digest=item["digest"] as? String,!digest.isEmpty {
                let value=digest.lowercased().replacingOccurrences(of:#"^sha256:"# ,with:"",options:.regularExpression)
                if kind == .external || ((kind == .compatible || kind == .studio) && value.wholeMatch(of:#/[a-f0-9]{64}/#) != nil) {
                    model.manifestDigest=value
                }
            }
            model.readMetadata(item)
            // /api/tags often omits /api/show fields. Never inherit paths or service identity.
            if kind == .external,let port,let digest=model.manifestDigest,!digest.isEmpty,
               let cached=prior[name]?.first(where:{$0.servicePort==port && $0.size==bytes && $0.manifestDigest==digest}) {
                if model.maxContext==nil {model.maxContext=cached.maxContext}
                if model.capabilities==nil {model.capabilities=cached.capabilities}
                if !scannedDigests.contains(digest),model.reasoningLevels==nil {
                    model.reasoningLevels=cached.reasoningLevels
                    model.defaultReasoningLevel=cached.defaultReasoningLevel
                }
                // Prefer this scan's manifest and engine declarations to inferred tags from a previous scan.
                if !scannedDigests.contains(digest),model.modelFormat==nil || model.modelFormat==cached.modelFormat {
                    if model.layerPrecisions==nil {
                        if model.notes.isEmpty {model.notes=cached.notes}
                        if model.notes==cached.notes {model.layerPrecisions=cached.layerPrecisions}
                    }
                    if let tags=cached.detectedTags,!tags.isEmpty {
                        let partial=model.detectedTags != nil
                        model.detectedTags=tags
                        // Replay only the supplied fields so an explicit false affects just its own feature.
                        if partial {model.detectTags(item)}
                    }
                    if model.modelFormat==nil {model.modelFormat=cached.modelFormat}
                }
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
                    }else if let legacy=prior[current.name]?.first(where:{
                        ($0.apiOwner==nil && $0.servicePort==current.servicePort) ||
                        (current.separateService==true && current.sameEndpoint(as:$0))
                    }) {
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
            // Only the original endpoint inherits the formerly unscoped counter, never a disk link.
            if let old=prior[found[i].name]?.first(where:{found[i].sameEndpoint(as:$0)}),old.diskUsageID==nil {
                found[i].legacyAPIUsageID=old.separateService==true ? old.legacyAPIUsageID:old.usageID
            }
        }
        return found
    }

    // Compare server strings with known files only. Never resolve a path supplied by an API.
    static func fileServiceMatches(_ files:[LocalModel],_ services:[LocalModel],
                                properties:[Int:(path:String?,context:Int?)])->[String:[LocalModel]] {
        guard !properties.isEmpty else{return [:]}
        let kinds=Set(services.compactMap{$0.apiEngine?.fileBackend})
        var paths=[Backend:[String:Set<String>]](),matches=[String:[LocalModel]]()
        for file in files where kinds.contains(file.backend) && file.path.hasPrefix("/") {
            func index(_ path:String) {paths[file.backend,default:[:]][path,default:[]].insert(file.id)}
            index(file.path)
            if let resolved=realpath(file.path,nil) {
                defer {free(resolved)}
                let path=String(cString:resolved)
                index(path)
                if path.hasPrefix("/private/") {index((path as NSString).standardizingPath)}
            }
        }
        for var service in services {
            guard let backend=service.apiEngine?.fileBackend,let files=paths[backend],
                  let port=service.servicePort,let props=properties[port],
                  let ids=files[props.path ?? service.name],ids.count==1,let id=ids.first,
                  !service.name.hasPrefix("/") || files[service.name]==ids else{continue}
            service.serviceContext=props.context ?? service.serviceContext
            matches[id,default:[]].append(service)
        }
        return matches
    }

    // Replacing one folder must not drop other libraries or the live endpoint's usage history.
    static func excluding(_ folder:String,from models:[LocalModel],keeping folders:[String]=[])->[LocalModel] {
        func prefix(_ path:String)->String {URL(fileURLWithPath:path).resolvingSymlinksInPath().path+"/"}
        // A parent cannot replace a separately added library that its enumerator skips.
        func covers(_ root:String,_ file:String)->Bool {
            guard file.hasPrefix(root) else{return false}
            let parts=file.dropFirst(root.count).split(separator:"/")
            for (depth,part) in parts.enumerated() {
                if depth>=maxFolderDepth || part.hasPrefix(".") || skippedFolders.contains(String(part)) {return false}
                // Ollama has its own enumerator rooted at the manifests directory.
                if part=="manifests" || part=="manifests-v2" {return true}
            }
            return true
        }
        let root=prefix(folder),retained=folders.map(prefix)
        return models.compactMap{model in
            let file=model.catalogPath+"/"
            guard covers(root,file),!retained.contains(where:{covers($0,file)}) else{return model}
            guard model.backend == .external else{return nil}
            var service=model
            service.repository=nil
            service.manifestPath=nil
            return service
        }
    }

    static func merge(_ disk:[LocalModel],_ ollama:Object?,_ studio:Object?,_ compatible:Object?=nil,previous:[LocalModel]=[],engines:[Int:APIEngine]=[:])->[LocalModel] {
        let digests=Set(disk.compactMap(\.manifestDigest))
        var models=disk+serviceModels(.external,ollama,previous:previous,scannedDigests:digests)+serviceModels(.studio,studio,previous:previous)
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
        // Keep the disk identity across starts. Pinned API endpoints and ambiguous
        // copies remain separate so the user can choose the intended port.
        let installed=Dictionary(grouping:models.indices.filter{models[$0].strataFamily},by:{models[$0].backend.rawValue+"|"+models[$0].name})
        let live=Dictionary(grouping:models.indices.filter{models[$0].apiEngine?.strataFamily==true},by:{(models[$0].apiEngine?.rawValue ?? "")+"|"+models[$0].name})
        let previousStrata=previous.filter{$0.strataFamily || $0.apiEngine?.strataFamily==true}
        for (name,sources) in installed {
            for source in sources {
                if let prior=previousStrata.first(where:{$0.id==models[source].id}) {
                    models[source].diskUsageID=prior.diskUsageID
                }
            }
            guard let ports=live[name] else{continue}
            guard sources.count==1,ports.count==1 else {
                // When a second copy appears, the former shared usage ID stays
                // with the original installation. Each live choice is now port-specific.
                for i in ports {
                    models[i].separateService=true
                    models[i].legacyAPIUsageID=nil
                }
                continue
            }
            let i=ports[0],source=sources[0]
            if let levels=models[i].reasoningLevels {
                models[source].reasoningLevels=levels
                models[source].defaultReasoningLevel=models[i].defaultReasoningLevel
            }
            if !previousStrata.contains(where:{$0.id==models[source].id}),
               let prior=previousStrata.first(where:{$0.id==models[i].id}) {
                models[source].diskUsageID=prior.usageID
            }
            merged.insert(i)
        }
        for (source,targets) in links where targets.count==1 {
            let copy=models[source],i=targets[0]
            if let linked=models[i].diskUsageID,linked != copy.usageID,
               models[i].repository != nil || models[i].manifestDigest==nil {continue}
            if models[i].notes.isEmpty {models[i].notes=copy.notes}
            if models[i].detectedTags==nil {models[i].detectedTags=copy.detectedTags}
            if models[i].layerPrecisions==nil {models[i].layerPrecisions=copy.layerPrecisions}
            if models[i].modelFormat==nil {models[i].modelFormat=copy.modelFormat}
            if models[i].capabilities==nil {models[i].capabilities=copy.capabilities}
            if models[i].reasoningLevels==nil {
                models[i].reasoningLevels=copy.reasoningLevels
                models[i].defaultReasoningLevel=copy.defaultReasoningLevel
            }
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

// Only installed Apple Silicon CLIs can turn a local checkpoint into another launch choice.
// No executable or command line is ever taken from a downloaded model or its metadata.
enum AppleCLI {
    static func executable(_ kind:Backend,_ env:[String:String],_ user:URL)->URL? {
        #if arch(arm64)
        let name=kind == .mistralrs ? "mistralrs":kind.rawValue.lowercased()
        let bin=kind == .mistralrs ? env["GLIMMER_MISTRALRS"] ?? env["MISTRALRS_BIN"]:env[name.uppercased()+"_BIN"]
        var paths=[user.appendingPathComponent(".local/bin").path,"/opt/homebrew/bin","/usr/local/bin"]
        if kind == .mistralrs {
            paths.insert(user.appendingPathComponent(".cargo/bin").path,at:0)
            if let cargo=env["CARGO_HOME"],cargo.hasPrefix("/") {paths.insert(cargo+"/bin",at:0)}
        }
        paths+=(env["PATH"] ?? "").split(separator:":").filter{$0.hasPrefix("/")}.map(String.init)
        for file in [bin].compactMap({$0})+paths.map({$0+"/"+name}) where file.hasPrefix("/") && !file.contains("\0") {
            let url=URL(fileURLWithPath:file).resolvingSymlinksInPath()
            let dir=url.deletingLastPathComponent()
            guard !url.pathComponents.contains(where:{["models","snapshots","blobs","downloads","模型","下载"].contains($0.lowercased())}),
                  regularSize(url) != nil,Catalog.localItem(url),fm.isExecutableFile(atPath:url.path),
                  ![dir,dir.deletingLastPathComponent()].contains(where:{regularSize($0.appendingPathComponent("config.json")) != nil}) else{continue}
            return url
        }
        #endif
        return nil
    }

    static func mistralEnvironment(_ inherited:[String:String])->[String:String] {
        var env=inherited.filter{key,_ in
            !key.hasPrefix("MISTRALRS_") && !key.lowercased().hasSuffix("_proxy") &&
                !["HF_TOKEN","HUGGING_FACE_HUB_TOKEN","PYTHONPATH","PYTHONHOME","PYTHONSTARTUP"].contains(key)
        }
        env["NO_PROXY"]="*"
        env["HF_HUB_OFFLINE"]="1"
        env["HF_HUB_DISABLE_TELEMETRY"]="1"
        return env
    }

    // Safetensors and MLX share the snapshot layout, but a packed MLX checkpoint
    // is not a plain HF model. Check the architecture and tokenizer before launch.
    static func mistralVariant(_ source:LocalModel,_ cli:URL,_ info:Object,_ tokenizer:Object?,_ plainTemplate:String?)->LocalModel? {
        guard let classes=source.mlxClasses,classes.count==1,
              ModelRules.shared.mistralrsArchitectures?.contains(classes[0])==true else{return nil}
        let dir=URL(fileURLWithPath:source.path,isDirectory:true)
        func local(_ name:String)->URL? {
            let file=dir.appendingPathComponent(name).resolvingSymlinksInPath()
            guard Catalog.localItem(file),fm.isReadableFile(atPath:file.path),(regularSize(file) ?? 0)>0 else{return nil}
            return file
        }
        for config in [info,info["text_config"] as? Object,info["vision_config"] as? Object].compactMap({$0}) {
            guard config["auto_map"]==nil,config["quantization"]==nil,config["quantization_config"]==nil,
                  config["compression_config"]==nil,config["load_in_4bit"] as? Bool != true,
                  config["load_in_8bit"] as? Bool != true else{return nil}
        }
        guard !cli.path.hasPrefix(dir.resolvingSymlinksInPath().path+"/"),info["is_encoder_decoder"] as? Bool != true,
              local("tokenizer.json") != nil,local("tokenizer_config.json") != nil,
              let tokenizer,tokenizer["auto_map"]==nil,let plainTemplate else{return nil}
        var item=variant(source,.mistralrs)
        let details=info.merging(["chat_template":plainTemplate]){_,v in v}
        item.capabilities=Catalog.features(details)
        item.reasoningLevels=Catalog.reasoningLevels(details)
        item.defaultReasoningLevel=Catalog.defaultReasoningLevel(details,levels:item.reasoningLevels)
        if source.mlxVision != true {item.capabilities?.removeAll{$0=="视觉"}}
        item.modelFormat="SAFETENSORS"
        if classes[0]=="Mistral3ForConditionalGeneration" {
            guard info["text_config"] is Object,info["vision_config"] is Object,
                  let path=local("preprocessor_config.json"),let processor=dict(path),!processor.isEmpty,processor["auto_map"]==nil else{return nil}
            // The processor validates the architecture. Runtime input restrictions still apply.
        }else if info["vision_config"] is Object {return nil}
        return item
    }

    // Basalt's registry varies by release. Ask once per scan, with validated model_type
    // identifiers only, never a path to the checkpoint. No server or weights are loaded.
    static func supportedTypes(_ models:[LocalModel],_ cli:URL)->Set<String> {
        let types=Set(models.compactMap(\.mlxType))
        guard !types.isEmpty,!Task.isCancelled else{return []}
        let process=Process(),pipe=Pipe(),done=DispatchSemaphore(value:0)
        process.executableURL=cli
        process.arguments=["models","types"]+Array(types.sorted().prefix(120))
        process.currentDirectoryURL=URL(fileURLWithPath:"/")
        process.standardInput=FileHandle.nullDevice
        process.standardError=FileHandle.nullDevice
        process.standardOutput=pipe
        process.terminationHandler={_ in done.signal()}
        do {try process.run()}catch{return []}
        guard done.wait(timeout:.now()+4) == .success else{
            if process.isRunning {kill(process.processIdentifier,SIGKILL)}
            return []
        }
        guard process.terminationStatus==0,
              let data=try? pipe.fileHandleForReading.read(upToCount:16384) else{return []}
        return types.intersection(String(decoding:data,as:UTF8.self).split(whereSeparator:\.isWhitespace).map(String.init))
    }

    // install/families.py: a Splash target cannot run without its matching draft.
    private static let families=["Qwen3.8-27B","Qwen3.6-35B-A3B","Qwen3.5-122B-A10B","Qwen3.8-Flash-Next",
                                 "Qwen4-35B-A3B","Flint","Inkling-2-Mini","Muse-Glimmer-1.5-30B"]
    private static func draftName(_ family:String)->String {
        if family=="Qwen3.5-122B-A10B" {return "Ornith-1.5-122B-DFlash2"}
        return family+(family.hasPrefix("Muse-") ? "-assistant":"-DFlash2")
    }
    // Adding a single target folder must also work when its draft lives in an existing
    // Hugging Face snapshot. Consult only the matching repository, never a whole second scan.
    static func cachedDraft(_ family:String,_ env:[String:String],_ user:URL)->String? {
        var hubs=["HF_HUB_CACHE","HUGGINGFACE_HUB_CACHE"].compactMap{env[$0]}
        if let hf=env["HF_HOME"] {hubs.append(hf+"/hub")}
        if let cache=env["XDG_CACHE_HOME"] {hubs.append(cache+"/huggingface/hub")}
        hubs+=[user.path+"/.cache/huggingface/hub",user.path+"/Library/Caches/huggingface/hub"]
        var repos=[(family.hasPrefix("Muse-") ? "meta-models":"incoai")+"--"+draftName(family)]
        if family=="Qwen4-35B-A3B" {repos.append("RadixArk--Qwen4-35B-A3B-Dflash2")}
        for hub in hubs where hub.hasPrefix("/") && !hub.contains("\0") {
            for repo in repos {
                let snapshots=URL(fileURLWithPath:hub).appendingPathComponent("models--"+repo+"/snapshots")
                guard Catalog.localItem(snapshots.resolvingSymlinksInPath()),
                      let revisions=try? fm.contentsOfDirectory(atPath:snapshots.path) else{continue}
                for revision in revisions.sorted().prefix(32) {
                    let dir=snapshots.appendingPathComponent(revision)
                    if draft(in:dir)==family {return dir.path}
                }
            }
        }
        return nil
    }
    static func family(_ model:LocalModel)->String? {
        // An MLX config may refer to a base model. Never select a draft from this display hint.
        let name=(model.name+" "+(model.backend == .mlx ? "":model.modelName ?? "")).lowercased().replacingOccurrences(of:"[_ ]+",with:"-",options:.regularExpression)
        guard !name.contains("-dflash2"),!name.contains("-assistant") else{return nil}
        if name.contains("ornith-1.5-122b") {return "Qwen3.5-122B-A10B"}
        return families.first{name.contains($0.lowercased())}
    }
    static func draft(in dir:URL)->String? {
        let parent=dir.deletingLastPathComponent()
        let folder=parent.lastPathComponent=="snapshots" ? parent.deletingLastPathComponent():dir
        let repo=folder.lastPathComponent.lowercased().components(separatedBy:"--").last ?? ""
        guard let family=families.first(where:{repo==draftName($0).lowercased()}),
            Catalog.localItem(dir.appendingPathComponent("config.json").resolvingSymlinksInPath()),
            let info=dict(dir.appendingPathComponent("config.json")),!info.isEmpty,
            let files=try? fm.contentsOfDirectory(atPath:dir.path) else{return nil}
        let weights=Set(files.filter{$0.hasSuffix(".safetensors")})
        guard !weights.isEmpty else{return nil}
        if files.contains("model.safetensors.index.json") {
            guard let map=dict(dir.appendingPathComponent("model.safetensors.index.json"))?["weight_map"] as? [String:String],
                  !map.isEmpty,Set(map.values).isSubset(of:weights) else{return nil}
        }
        for file in weights {
            let url=dir.appendingPathComponent(file).resolvingSymlinksInPath()
            guard Catalog.localItem(url),let bytes=regularSize(url),
                  MLXRuntime.tensorNames(in:url,bytes:bytes)?.isEmpty==false else{return nil}
        }
        return family
    }
    static func variant(_ source:LocalModel,_ kind:Backend,_ draft:String?=nil)->LocalModel {
        var model=LocalModel(backend:kind,name:source.name,path:source.path,notes:source.notes,size:source.size,
                             maxContext:source.maxContext,capabilities:source.capabilities,reasoningLevels:source.reasoningLevels,
                             defaultReasoningLevel:source.defaultReasoningLevel)
        model.modelName=source.modelName
        model.modelFormat=source.backend.rawValue
        model.detectedTags=source.detectedTags
        model.layerPrecisions=source.layerPrecisions
        if let draft {
            model.splashDraft=draft
            if !(family(source) ?? "").hasPrefix("Muse-") {model.notes.append("DFlash2")}
            if source.backend == .gguf {
                model.ggufProjector=source.ggufProjector
                model.capabilities=source.capabilities ?? ["文本"]
            }
            if let limit=model.maxContext {model.maxContext=min(limit,1048576)}
        }
        return model
    }

    // Splash's packaged installation publishes models/<owner>/<repo[:variant]> links.
    // Hashed selections can refer to arbitrary adapters, so never infer a command from them.
    private static func library(_ cli:URL,_ env:[String:String],_ user:URL)->URL {
        if let data=env["SPLASH_DATA_DIR"],data.hasPrefix("/"),!data.contains("\0") {
            return URL(fileURLWithPath:data).appendingPathComponent("models")
        }
        let source=cli.deletingLastPathComponent().appendingPathComponent("install/models")
        if fm.fileExists(atPath:source.path) {return source}
        return user.appendingPathComponent("Library/Application Support/Splash/models")
    }
    static func installed(_ cli:URL,_ env:[String:String],_ user:URL)->[LocalModel] {
        let root=library(cli,env,user)
        guard Catalog.localItem(root.resolvingSymlinksInPath()),let owners=try? fm.contentsOfDirectory(atPath:root.path) else{return []}
        var found=[LocalModel]()
        for owner in owners where !owner.hasPrefix(".") && !Task.isCancelled {
            let dir=root.appendingPathComponent(owner)
            guard dir.resolvingSymlinksInPath().path==root.resolvingSymlinksInPath().appendingPathComponent(owner).path,
                  let repos=try? fm.contentsOfDirectory(atPath:dir.path) else{continue}
            for repo in repos where !Task.isCancelled {
                if let model=assembly(owner+"/"+repo,root) {found.append(model)}
            }
        }
        return found
    }
    private static func assembly(_ name:String,_ root:URL)->LocalModel? {
        guard name.wholeMatch(of:#/[a-zA-Z0-9_][a-zA-Z0-9_.-]*/[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,95}(:[a-zA-Z0-9_.-]{1,64})?/#) != nil,
              !name.contains(".."),!name.contains("--") else{return nil}
        let link=root.appendingPathComponent(name),dir=link.resolvingSymlinksInPath()
        guard dir.deletingLastPathComponent().path==root.resolvingSymlinksInPath().appendingPathComponent(".resolved").path,
              Catalog.localItem(dir),let record=dict(dir.appendingPathComponent("model.json")),
              record["version"] as? Int==1,record["model"] as? String==name,
              let format=record["target_format"] as? String,["gguf","mlx-affine"].contains(format),
              let files=record["files"] as? [String:Object],files["config.json"] != nil,files["draft/config.json"] != nil,
              files.keys.contains(where:{$0.hasPrefix("draft/") && $0.hasSuffix(".safetensors")}),
              files.keys.contains(where:{$0.hasPrefix("target/") && $0.hasSuffix(format=="gguf" ? ".gguf":".safetensors")}),
              files.keys.contains(where:{$0.hasPrefix("tokenizer/") && $0.hasSuffix("tokenizer.json")}) else{return nil}
        var size:Int64=0
        for (file,entry) in files {
            let url=dir.appendingPathComponent(file).resolvingSymlinksInPath()
            guard !file.hasPrefix("/"),!file.contains(".."),!file.contains("\0"),Catalog.localItem(url),
                  let bytes=entry["bytes"] as? Int64,bytes>=0,regularSize(url)==bytes,bytes<=Int64.max-size else{return nil}
            size+=bytes
        }
        let vision:Bool
        switch record["vision_format"] as? String {
        case "gguf":vision=files["vision/mmproj.gguf"] != nil
        case "safetensors":vision=files.keys.contains{$0.hasPrefix("vision/") && $0.hasSuffix(".safetensors")}
        default:vision=false
        }
        let tokenizer=dir.appendingPathComponent("tokenizer")
        var capabilities:Object=["capabilities":vision ? ["completion","vision"]:["completion"]]
        if files["tokenizer/chat_template.jinja"] != nil {
            capabilities["chat_template"]=Catalog.templateFile(in:tokenizer)
        }
        if capabilities["chat_template"]==nil,files["tokenizer/tokenizer_config.json"] != nil {
            capabilities["chat_template"]=dict(tokenizer.appendingPathComponent("tokenizer_config.json"))?["chat_template"]
        }
        let config=dict(dir.appendingPathComponent("config.json"))
        let limit=Catalog.contextLimit(config)
        let notes=name.lowercased().contains("muse-glimmer") ? []:["DFlash2"]
        let sources=[record,config,capabilities].compactMap{$0}
        let levels=sources.lazy.compactMap(Catalog.reasoningLevels).first
        var model=LocalModel(backend:.splash,name:name,path:link.path,notes:notes,size:size,maxContext:limit.map{min($0,1048576)},
                          capabilities:Catalog.features(capabilities),reasoningLevels:levels,
                          defaultReasoningLevel:sources.lazy.compactMap{Catalog.defaultReasoningLevel($0,levels:levels)}.first,
                          modelFormat:format=="gguf" ? "GGUF":"MLX")
        // Only the validated target describes the model. The draft may have its own precision.
        if format=="mlx-affine",let config {
            model.detectTags(config)
            if let label=ModelRules.quantizationLabel(config) {model.notes.insert(label,at:0)}
        }
        return model
    }

    static func resolve(_ model:LocalModel,_ env:[String:String],_ user:URL)throws->(LocalModel,URL) {
        let kind=model.backend
        guard let runtime=executable(kind,env,user) else{throw Issue("找不到 \(kind.rawValue) 引擎 请刷新模型列表")}
        let invalid=Issue("\(kind.rawValue) 模型文件已变化 请刷新列表")
        guard model.path.hasPrefix("/"),!model.path.contains("\0") else{throw invalid}
        if kind == .splash,model.splashDraft==nil {
            guard let fresh=assembly(model.name,library(runtime,env,user)),fresh.id==model.id,fresh.size==model.size else{throw invalid}
            return (fresh,runtime)
        }
        let path=URL(fileURLWithPath:model.path)
        let raw=path.pathExtension.lowercased()=="gguf" ? Catalog.inspectedGGUF(.init(backend:.gguf,name:path.deletingPathExtension().lastPathComponent,path:model.path)):Catalog.inspectedMLX(path)
        guard let raw,raw.size==model.size,raw.name==model.name else{throw invalid}
        if kind == .basalt {
            guard raw.backend == .mlx,supportedTypes([raw],runtime).contains(raw.mlxType ?? "") else{
                throw Issue("当前 Basalt 不支持此模型 请刷新列表")
            }
            return (variant(raw,kind),runtime)
        }
        guard let path=model.splashDraft,path.hasPrefix("/"),!path.contains("\0"),
              let expected=family(raw),draft(in:URL(fileURLWithPath:path))==expected else{
            throw Issue("缺少匹配的 Splash 草稿模型 请刷新列表")
        }
        let target=raw.backend == .gguf ? Catalog.Projectors().paired(raw):raw
        return (variant(target,kind,path),runtime)
    }
    static func identifier(_ model:LocalModel)->String {
        if model.backend == .splash && model.splashDraft==nil {return model.name}
        let slug=model.name.replacingOccurrences(of:"[^a-zA-Z0-9_]+",with:"-",options:.regularExpression)
        let name=String(slug.prefix(88)).trimmingCharacters(in:CharacterSet(charactersIn:"-"))
        return "local/"+(name.isEmpty ? "glimmer":name)
    }
}

/// Resolve the engine before stopping a running model and again at launch.
enum MLXRuntime {
    struct Architecture:Hashable {
        let type:String
        var classes:[String]=[]
        var vision=false
        // Only the top-level architecture identifies a standalone draft, never a DFlash badge.
        var draftOnly:Bool {
            classes.isEmpty ? type.lowercased()=="dflash":classes.allSatisfy{$0.lowercased().hasSuffix("draftmodel")}
        }
    }

    static func classes(_ config:Object)->[String] {
        if let single=config["architectures"] as? String {return [single]}
        return config["architectures"] as? [String] ?? []
    }

    // Text-only repacks often retain the upstream vision_config but omit preprocessing files.
    private static func visionEnabled(in folder:URL,config:Object)->Bool {
        guard Catalog.features(config)?.contains("视觉")==true else{return false}
        return ["preprocessor_config.json","processor_config.json"].contains {
            let file=folder.appendingPathComponent($0).resolvingSymlinksInPath()
            // A native processor can coexist with an auto_map hint. Do not import checkpoint code.
            return Catalog.localItem(file) && dict(file)?.isEmpty==false
        }
    }

    private typealias Launcher=(file:URL,root:URL)
    private static func server(in bin:URL,vision:Bool)->Launcher? {
        let file=bin.appendingPathComponent(vision ? "mlx_vlm.server":"mlx_lm.server")
        guard let root=launcherRoot(file) else{return nil}
        return (file,root)
    }
    static func launcherRoot(_ file:URL)->URL? {
        guard fm.isExecutableFile(atPath:file.path),(regularSize(file) ?? 0)>0,
              let handle=try? FileHandle(forReadingFrom:file) else{return nil}
        defer {try? handle.close()}
        // A moved venv can leave an executable launcher pointing at a missing interpreter.
        if let data=try? handle.read(upToCount:4096),data.starts(with:"#!".utf8) {
            let text=String(decoding:data.dropFirst(2),as:UTF8.self)
            guard var interpreter=text.split(whereSeparator:\.isWhitespace).first,interpreter.hasPrefix("/") else{return nil}
            // pip/uv wrap the Python path in a shell trampoline when it contains spaces.
            if interpreter=="/bin/sh",let wrapped=text.firstMatch(of:#/^\/bin\/sh\r?\n'''exec' "(\/[^"\r\n]+)" "\$0" "\$@"/#) {
                interpreter=wrapped.1
            }
            guard fm.isExecutableFile(atPath:String(interpreter)),regularSize(URL(fileURLWithPath:String(interpreter))) != nil else{return nil}
            // A copied entry point can sit outside its venv. Keep the venv prefix even if Python itself is a link.
            let python=URL(fileURLWithPath:String(interpreter))
            let root=python.deletingLastPathComponent().deletingLastPathComponent()
            if python.lastPathComponent.hasPrefix("python"),
               fm.isReadableFile(atPath:root.appendingPathComponent("pyvenv.cfg").path) ||
               fm.fileExists(atPath:root.appendingPathComponent("conda-meta").path) {return root}
        }
        return file.resolvingSymlinksInPath().deletingLastPathComponent().deletingLastPathComponent()
    }

    private static func virtualServer(in root:URL,vision:Bool=false)->Launcher? {
        guard fm.isReadableFile(atPath:root.appendingPathComponent("pyvenv.cfg").path) else{return nil}
        return server(in:root.appendingPathComponent("bin"),vision:vision)
    }

    // Only a user-selected project may supply a .venv. Never look beside downloaded weights.
    static func projectEnvironment(in folder:URL)->URL? {
        [folder,folder.appendingPathComponent(".venv"),folder.appendingPathComponent("venv")].first{virtualServer(in:$0) != nil || virtualServer(in:$0,vision:true) != nil}
    }

    static func serverBins(_ env:[String:String],_ userHome:URL)->[URL] {
        func directory(_ key:String)->URL? {
            guard let value=env[key],value.hasPrefix("/") else{return nil}
            return URL(fileURLWithPath:value,isDirectory:true)
        }
        let data=directory("XDG_DATA_HOME") ?? userHome.appendingPathComponent(".local/share")
        let tools=directory("UV_TOOL_DIR") ?? data.appendingPathComponent("uv/tools")
        let bin=directory("UV_TOOL_BIN_DIR") ?? directory("XDG_BIN_HOME") ?? data.deletingLastPathComponent().appendingPathComponent("bin")
        let active=["VIRTUAL_ENV","UV_PROJECT_ENVIRONMENT","CONDA_PREFIX"].compactMap(directory).map{$0.appendingPathComponent("bin")}
        let path=(env["PATH"] ?? "").split(separator:":").filter{$0.hasPrefix("/")}.map{URL(fileURLWithPath:String($0))}
        let shortcuts=[directory("PIPX_BIN_DIR")].compactMap{$0}
        var bins=active + shortcuts + [bin,tools.appendingPathComponent("mlx-lm/bin"),tools.appendingPathComponent("mlx_lm/bin"),
            tools.appendingPathComponent("mlx-vlm/bin"),tools.appendingPathComponent("mlx_vlm/bin"),
            data.appendingPathComponent("pipx/venvs/mlx-lm/bin"),userHome.appendingPathComponent(".local/bin"),userHome.appendingPathComponent(".lmstudio/bin"),
            URL(fileURLWithPath:"/opt/homebrew/bin"),URL(fileURLWithPath:"/usr/local/bin")] + path
        // Finder does not inherit an activated shell. Limit discovery to managed install roots,
        // never arbitrary projects, downloaded models or the uv wheel cache.
        var roots=[tools,data.appendingPathComponent("pipx/venvs")]
        roots+=[".virtualenvs",".venvs",".local/pipx/venvs",".pyenv/versions",".conda/envs","miniforge3/envs","miniconda3/envs",
                "anaconda3/envs","Library/Python","Library/Application Support/uv/tools"].map{userHome.appendingPathComponent($0)}
        if let pipx=directory("PIPX_HOME") {roots.append(pipx.appendingPathComponent("venvs"))}
        if let root=directory("PYENV_ROOT") {roots.append(root.appendingPathComponent("versions"))}
        if let root=directory("WORKON_HOME") {roots.append(root)}
        for path in (env["CONDA_ENVS_PATH"] ?? "").split(separator:":") where path.hasPrefix("/") && !path.contains("\0") {
            roots.append(URL(fileURLWithPath:String(path),isDirectory:true))
        }
        var seen=Set<String>()
        for root in roots where root.path != "/" && seen.insert(root.path).inserted {
            if Task.isCancelled {return []}
            let names=(try? fm.contentsOfDirectory(atPath:root.path)) ?? []
            for name in names.filter({!$0.hasPrefix(".")}).sorted().prefix(128) {
                bins.append(root.appendingPathComponent(name+"/bin"))
            }
        }
        seen.removeAll(keepingCapacity:true)
        return bins.filter{seen.insert($0.path).inserted}
    }

    // Inspect installed Python packages as data. Do not execute an interpreter during discovery.
    private static func moduleNames(in package:URL,matching types:Set<Architecture>)->[Architecture:String] {
        // MLX-LM moved these tables out of utils.py. Older versions use the raw type.
        for file in ["models/__init__.py","utils.py"] {
            let source=package.appendingPathComponent(file)
            guard let size=regularSize(source),size<1024*1024,let data=jsonData(source),
                  let text=String(data:data,encoding:.utf8),
                  let block=text.firstMatch(of:#/(?m)^MODEL_REMAPPING(?:\s*:[^=\n]+)?\s*=\s*\{([^}]*)\}/#) else{continue}
            var aliases=[String:String](),overrides=[String:[String:String]]()
            for match in block.1.matches(of:#/["']([\w-]+)["']\s*:\s*["']([\w-]+)["']/#) {
                aliases[String(match.1)]=String(match.2)
            }
            if let table=text.firstMatch(of:#/(?m)^MODEL_ARCHITECTURE_REMAPPING(?:\s*:[^=\n]+)?\s*=\s*\{([^}]*)\}/#) {
                for m in table.1.matches(of:#/\(\s*["']([\w-]+)["']\s*,\s*["']([\w-]+)["']\s*\)\s*:\s*["']([\w-]+)["']/#) {
                    overrides[String(m.1),default:[:]][String(m.2)]=String(m.3)
                }
            }
            let normalize=text.contains("def lookup_name(")
            var names=[Architecture:String]()
            for item in types {
                let key=normalize ? item.type.lowercased().replacingOccurrences(of:"-",with:"_"):item.type
                names[item]=item.classes.lazy.compactMap{overrides[key]?[$0]}.first ?? aliases[key] ?? key
            }
            return names
        }
        return [:]
    }
    private static func modules(in root:URL,matching types:Set<Architecture>,vision:Bool)->Set<Architecture> {
        var names=Set<Architecture>()
        let lib=root.appendingPathComponent("lib")
        var sites=[lib.appendingPathComponent("python/site-packages")]
        for name in (try? fm.contentsOfDirectory(atPath:lib.path)) ?? [] where name.hasPrefix("python3.") {
            sites.append(lib.appendingPathComponent(name+"/site-packages"))
        }
        for site in sites {
            let package=site.appendingPathComponent(vision ? "mlx_vlm":"mlx_lm")
            let folder=package.appendingPathComponent("models")
            guard let files=try? fm.contentsOfDirectory(atPath:folder.path) else{continue}
            let aliases=moduleNames(in:package,matching:types)
            let entries=Set(files)
            for type in types {
                let name=aliases[type] ?? type.type
                let python=entries.contains(name+".py")
                guard python || entries.contains(name) else{continue}
                let url=folder.appendingPathComponent(python ? name+".py":name+"/__init__.py")
                guard (regularSize(url) ?? 0)>0,fm.isReadableFile(atPath:url.path) else{continue}
                names.insert(type)
            }
        }
        return names
    }

    static func engines(for types:Set<String>,preferredEnvironment:String?=nil,
                        environment:[String:String]=ProcessInfo.processInfo.environment,userHome:URL=home)->[String:URL] {
        let found=engines(for:Set(types.map{Architecture(type:$0)}),preferredEnvironment:preferredEnvironment,
                          environment:environment,userHome:userHome)
        return Dictionary(uniqueKeysWithValues:found.map{($0.key.type,$0.value)})
    }

    // One pass per catalog, with exactly the same selection rules when a model starts.
    static func engines(for types:Set<Architecture>,preferredEnvironment:String?=nil,
                        environment:[String:String]=ProcessInfo.processInfo.environment,userHome:URL=home)->[Architecture:URL] {
        var result=[Architecture:URL]()
        guard !types.isEmpty else{return result}
        let bins=serverBins(environment,userHome)
        for vision in [true,false] {
            let pending=Set(types.filter{result[$0]==nil && (!vision || $0.vision)})
            guard !pending.isEmpty else{continue}
            let target=result.count + pending.count
            var checked=Set<String>()
            func match(_ launcher:Launcher) {
                guard checked.insert(launcher.root.resolvingSymlinksInPath().path).inserted else{return}
                for name in modules(in:launcher.root,matching:pending,vision:vision) where result[name]==nil {result[name]=launcher.file}
            }
            if let preferredEnvironment,preferredEnvironment.hasPrefix("/"),
               let file=virtualServer(in:URL(fileURLWithPath:preferredEnvironment,isDirectory:true),vision:vision) {match(file)}
            for bin in bins {
                if Task.isCancelled {return [:]}
                if result.count==target {break}
                if let file=server(in:bin,vision:vision) {match(file)}
            }
        }
        return result
    }

    static func configuration(in folder:URL)->Object? {
        guard var info=dict(folder.appendingPathComponent("config.json")) else{return nil}
        let sidecar=folder.appendingPathComponent("hf_quant_config.json")
        if quantization(info)==nil,fm.fileExists(atPath:sidecar.path) {
            guard Catalog.localItem(sidecar.resolvingSymlinksInPath()),let value=dict(sidecar) else{return nil}
            info["quantization_config"]=value
        }
        return info
    }

    static func quantization(_ config:Object)->Object? {
        let text=config["text_config"] as? Object
        return (config["quantization"] ?? config["quantization_config"] ?? text?["quantization"] ?? text?["quantization_config"]) as? Object
    }

    private static let tensorWidths:[String:Int64]=[
        "BOOL":1,"U8":1,"I8":1,"F8_E4M3":1,"F8_E5M2":1,"F8_E8M0":1,
        "U16":2,"I16":2,"F16":2,"BF16":2,"U32":4,"I32":4,"F32":4,
        "U64":8,"I64":8,"F64":8,"C64":8]
    // Read only the safetensors header. A nonempty file can be a Git LFS pointer or an incomplete download.
    static func tensorNames(in url:URL,bytes:Int64,headers:Catalog.SwitchHeaders?=nil)->Set<String>? {
        tensorInfo(in:url,bytes:bytes,headers:headers)?.names
    }
    private static func tensorInfo(in url:URL,bytes:Int64,headers:Catalog.SwitchHeaders?)->(names:Set<String>,plain:Bool)? {
        guard bytes>8,Catalog.localItem(url.resolvingSymlinksInPath()),
              let stream=try? FileHandle(forReadingFrom:url) else{return nil}
        defer {try? stream.close()}
        guard let prefix=try? stream.read(upToCount:8),prefix.count==8 else{return nil}
        let n=prefix.withUnsafeBytes{UInt64(littleEndian:$0.loadUnaligned(as:UInt64.self))}
        guard n>0,n<=100_000_000,n<=bytes-8,
              let data=try? stream.read(upToCount:Int(n)),data.count==n,data.first==123 else{return nil}
        let key=headers.map{_ in Catalog.SwitchHeaders.Key(path:url.resolvingSymlinksInPath().path,size:bytes,digest:SHA256.hash(data:data))}
        if let key,let names=headers?.tensors[key] {return names}
        guard let header=(try? JSONSerialization.jsonObject(with:data)) as? Object else{return nil}
        let available=bytes-8-Int64(n)
        var ranges=[Range<Int64>]()
        var plain=true
        for (key,entry) in header where key != "__metadata__" {
            guard let tensor=entry as? Object,let dtype=tensor["dtype"] as? String,!dtype.isEmpty,
                  let shape=tensor["shape"] as? [Int64],shape.allSatisfy({$0>=0}),
                  let bounds=tensor["data_offsets"] as? [Int64],bounds.count==2,
                  bounds[0]>=0,bounds[0]<=bounds[1],bounds[1]<=available else{return nil}
            if dtype != "F16" && dtype != "BF16" && dtype != "F32" {plain=false}
            var length=bounds[1]-bounds[0]
            guard (length==0)==shape.contains(0) else{return nil}
            if length>0,let width=tensorWidths[dtype] {
                // Divide the byte span instead of multiplying untrusted dimensions.
                for dim in shape {
                    guard length.isMultiple(of:dim) else{return nil}
                    length/=dim
                }
                guard length==width else{return nil}
            }
            if bounds[0] != bounds[1] {ranges.append(bounds[0]..<bounds[1])}
        }
        var end:Int64=0
        for range in ranges.sorted(by:{$0.lowerBound<$1.lowerBound}) {
            guard range.lowerBound==end else{return nil}
            end=range.upperBound
        }
        guard end==available,!header.isEmpty else{return nil}
        let names=Set(header.keys).subtracting(["__metadata__"])
        if let headers,let key,data.count<=headers.remaining {
            headers.tensors[key]=(names,plain)
            headers.remaining-=data.count
        }
        return (names,plain)
    }

    // Use the same checks for discovery and launch, including partially downloaded snapshots.
    static func validatedSize(in folder:URL,config:Object,headers:Catalog.SwitchHeaders?=nil)throws->Int64 {
        try validatedLayout(in:folder,config:config,headers:headers).size
    }
    private static let imageComponents:Set<Substring>=["visual","vision","vision_model","vision_tower","vision_encoder",
        "vision_transformer","image_encoder","image_tower","vision_backbone","vpm","vit","img_encoder","image_model"]
    static func validatedLayout(in folder:URL,config:Object,headers:Catalog.SwitchHeaders?)throws->(size:Int64,plain:Bool,vision:Bool) {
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
        guard config["model_file"] == nil || config["model_file"] is NSNull else {
            throw Issue("此架构需要自定义代码，请换用兼容模型。")
        }
        let architectures=classes(config)
        if !architectures.isEmpty,
           architectures.allSatisfy({$0.range(of:"(?i)For(MaskedLM|SequenceClassification|TokenClassification|ImageClassification)|Embedding|EncoderModel|^CLIP|^Whisper|^Bert",options:.regularExpression) != nil}) {
            throw Issue("此架构不支持文本对话")
        }
        let files=try? fm.contentsOfDirectory(atPath:folder.path)
        let shards=Set((files ?? []).filter{$0.hasPrefix("model") && $0.hasSuffix(".safetensors")})
        let invalid=Issue("MLX 权重索引无效或分卷不全。")
        let index="model.safetensors.index.json"
        let map=dict(folder.appendingPathComponent(index))?["weight_map"] as? [String:String]
        if files?.contains(index)==true {
            guard let weights=map,
                  !weights.isEmpty,Set(weights.values)==shards else{throw invalid}
        }
        if let first=shards.first(where:{$0.range(of:#"-\d{5}-of-\d{5}\.safetensors$"#,options:.regularExpression) != nil}) {
            let suffix="-00001-of-00001.safetensors"
            let prefix=String(first.dropLast(suffix.count))
            for part in 1...shards.count {
                let name=prefix+String(format:"-%05d-of-%05d.safetensors",part,shards.count)
                guard shards.contains(name) else{throw invalid}
            }
        }
        guard !shards.isEmpty else{throw Issue("缺少 MLX 权重，请检查模型目录。")}
        var total:Int64=0,indexed=0,plain=true
        // Reuse the validated shard headers. Text-only repacks often retain the original vision_config.
        let checkVision=config["vision_config"] is Object || (config["thinker_config"] as? Object)?["vision_config"] is Object
        var tower=false
        var packedKeys=Set<String>()
        for shard in shards {
            try Task.checkCancellation()
            let bytes=size(shard)
            guard bytes>0,bytes<=Int64.max-total,
                  let shardInfo=tensorInfo(in:folder.appendingPathComponent(shard),bytes:bytes,headers:headers),!shardInfo.names.isEmpty else{throw invalid}
            plain = plain && shardInfo.plain
            for key in shardInfo.names {
                if checkVision && !tower && key.split(separator:".").contains(where:imageComponents.contains) {tower=true}
                if let expected=map?[key] {
                    guard expected==shard else{throw invalid}
                    indexed+=1
                }
                if key.hasSuffix(".qweight") || key.hasSuffix(".scales") || key.hasSuffix(".g_idx") {packedKeys.insert(key)}
            }
            total+=bytes
        }
        if let map,indexed != map.count {throw invalid}
        if let quant=quantization(config),let method=(quant["quant_method"] as? String)?.lowercased() {
            let incompatible=Issue("当前 MLX 引擎不支持此量化格式")
            switch method {
            case "gptq","awq":
                // MLX-LM can convert packed 4-bit checkpoints without non-contiguous groups.
                guard quant["bits"] as? Int==4,!packedKeys.contains(where:{$0.hasSuffix(".g_idx")}) else{throw incompatible}
                let packed=packedKeys.filter{$0.hasSuffix(".qweight")}
                guard !packed.isEmpty,packed.allSatisfy({packedKeys.contains(String($0.dropLast(8))+".scales")}) else{throw incompatible}
            case "compressed-tensors":
                guard let format=quant["format"] as? String,
                      ["pack-quantized","nvfp4-pack-quantized","mxfp4-pack-quantized"].contains(format) else{throw incompatible}
            case "modelopt":
                guard ((quant["quantization"] as? Object) ?? quant)["quant_algo"] as? String=="NVFP4" else{throw incompatible}
            case "mlx","bitnet","mxfp4","mxfp8","fp8":break
            default:throw incompatible
            }
        }
        return (total,plain && packedKeys.isEmpty,tower && visionEnabled(in:folder,config:config))
    }

    static func resolve(_ model:LocalModel,preferredEnvironment:String?=nil,
                        environment:[String:String]=ProcessInfo.processInfo.environment,userHome:URL=home,
                        headers:Catalog.SwitchHeaders?=nil) throws -> URL {
        let folder=URL(fileURLWithPath:model.path,isDirectory:true)
        guard model.path.hasPrefix("/"),let config=configuration(in:folder),
              let type=config["model_type"] as? String else {
            throw Issue("无法读取 MLX 配置，请检查模型目录。")
        }
        let layout=try validatedLayout(in:folder,config:config,headers:headers)
        let architecture=Architecture(type:type,classes:classes(config),vision:layout.vision)
        guard let engine=engines(for:[architecture],preferredEnvironment:preferredEnvironment,
                                 environment:environment,userHome:userHome)[architecture] else {
            throw Issue("未找到支持此架构的 MLX 引擎。")
        }
        if model.engineLabel == .vlm,engine.lastPathComponent != "mlx_vlm.server" {
            throw Issue("未找到匹配的 MLX-VLM 引擎 请刷新列表")
        }
        return engine
    }
}
