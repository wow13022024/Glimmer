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
    init(_ text:String){message=text}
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
// Source tests run from the project root. An installed app only reads its bundled rules.
private struct ModelRules:Decodable {
    let spellings:[String]
    let prefixes:[[String]]
    let capabilities:[[String]]
    let capabilityOrder:[String]
    let nonChatTasks:Set<String>?
    let chatHints:Set<String>?
    let variantBadges:[[String]]?
    let precisionAliases:[String:String]?
    let quantization:[String]
    let ggufTypes:[String?]
    let contextFields:[String]
    let inferSSDArchitectures:[String]?
    let mistralrsArchitectures:[String]?
    let videoSizes:[String]?
    static let shared:ModelRules={
        let file:URL
        if Bundle.main.bundleURL.pathExtension=="app" {
            file=Bundle.main.bundleURL.appendingPathComponent("Contents/Resources/ModelRules.json")
        }else{
            file=URL(fileURLWithPath:"Resources/ModelRules.json")
        }
        guard let data=try? Data(contentsOf:file),let rules=try? JSONDecoder().decode(Self.self,from:data),
              rules.prefixes.allSatisfy({$0.count==2}),rules.capabilities.allSatisfy({$0.count==2}) else{
            // A damaged resource must not prevent startup or recognition by the original model ID.
            return Self(spellings:[],prefixes:[],capabilities:[],capabilityOrder:[],nonChatTasks:nil,chatHints:nil,
                        variantBadges:nil,precisionAliases:nil,quantization:[],ggufTypes:[],contextFields:[],inferSSDArchitectures:nil,mistralrsArchitectures:nil,videoSizes:nil)
        }
        return rules
    }()
    static let names=shared.spellings.reduce(into:[String:String]()) {$0[$1.lowercased()]=$1}
    // Compile once for all catalog entries. A decimal version such as Q4.1 is not Q4.
    static let precision:NSRegularExpression? = {
        guard !shared.quantization.isEmpty else{return nil}
        let pattern="(?<![a-z0-9])(?:"+shared.quantization.joined(separator:"|")+")(?![a-z0-9]|[.][0-9])"
        return try? NSRegularExpression(pattern:pattern,options:.caseInsensitive)
    }()
    // Shared display metadata. Runtime eligibility is validated independently by each engine.
    static func quantizationLabel(_ config:Object)->String? {
        let text=config["text_config"] as? Object
        let value=config["quantization"] ?? config["quantization_config"] ?? text?["quantization"] ?? text?["quantization_config"]
        let primary=quantSpec(value)
        guard config["quantization"] != nil,let details=config["quantization_config"],
              primary==nil || primary?.wholeMatch(of:#/[2-8]bit/#) != nil else{return primary}
        let refined=LocalModel.precisionLabel(primary?.uppercased(),quantSpec(details))
        return refined==primary?.uppercased() ? primary:refined
    }
    private static func quantSpec(_ value:Any?)->String? {
        if let name=value as? String {return LocalModel.quantization(name,exact:true)}
        guard let q=value as? Object else{return nil}
        let settings=(q["quantization"] as? Object) ?? q
        let mode=((settings["quant_algo"] ?? q["mode"] ?? q["quant_method"]) as? String)?.lowercased() ?? ""
        if let format=(q["format"] as? String)?.lowercased(),["nvfp4-pack-quantized","mxfp4-pack-quantized"].contains(format) {
            return String(format.prefix(5)).uppercased()
        }
        if mode=="compressed-tensors",let groups=q["config_groups"] as? Object {
            // Only a common, explicit weight/activation format is a model-wide label.
            guard groups.count<=64 else{return nil}
            var result:String?
            for group in groups.values {
                guard let part=group as? Object,let weights=part["weights"] as? Object,weights["type"] as? String=="int",
                      let width=weights["num_bits"] as? Int,[2,3,4,5,6,8].contains(width) else{return nil}
                var label="INT\(width)"
                if let input=part["input_activations"] as? Object,input["type"] as? String=="int",let a=input["num_bits"] as? Int {
                    label="W\(width)A\(a)"
                }
                guard LocalModel.quantization(label,exact:true) != nil,result==nil || label==result else{return nil}
                result=label
            }
            return result
        }
        let bits=(q["bits"] as? Int).flatMap{(2...8).contains($0) ? "\($0)bit":nil}
        if mode=="bitsandbytes" || mode=="bnb" {
            func enabled(_ value:Any?)->Bool? {
                guard let n=value as? NSNumber,CFGetTypeID(n)==CFBooleanGetTypeID() else{return nil}
                return n.boolValue
            }
            let load4=q["load_in_4bit"] ?? q["_load_in_4bit"]
            if enabled(q["load_in_8bit"] ?? q["_load_in_8bit"])==true {return "BNB_8BIT"}
            if enabled(load4)==false {return nil}
            if load4==nil || enabled(load4)==true,let type=(q["bnb_4bit_quant_type"] as? String)?.uppercased(),
               ["NF4","FP4"].contains(type) {return "BNB_"+type}
            if enabled(load4)==true {return "BNB_4BIT"}
            return bits.map{"BNB_"+$0.uppercased()}
        }
        if let bits,["awq","gptq","hqq"].contains(mode) {return (mode+"_"+bits).uppercased()}
        return LocalModel.quantization(mode,exact:true) ?? bits
    }

    // A mixed export can use different formats for language and vision. Keep only language-layer declarations.
    static func layerPrecisions(_ config:Object)->[String]? {
        guard let q=MLXRuntime.quantization(config) else{return nil}
        let settings=q["quantization"] as? Object ?? q
        guard settings["quant_algo"] as? String=="MIXED_PRECISION",
              let layers=settings["quantized_layers"] as? Object,layers.count<=65536 else{return nil}
        var formats=Set<String>()
        for (key,value) in layers {
            guard key.utf8.count<=256,key.firstMatch(of:#/^(?:(?:model\.)?(?:language_model\.)?layers|transformer\.(?:h|blocks))\.[0-9]+\./#) != nil,
                  let raw=(value as? Object)?["quant_algo"] as? String,raw.utf8.count<=32 else{continue}
            formats.insert(raw=="W4A16_NVFP4" ? "NVFP4":raw)
            if formats.count>16 {return nil}
        }
        let known=Set(formats.compactMap{LocalModel.quantization($0,exact:true)})
        return known.isEmpty ? nil:known.sorted()
    }

    static let containers:Set<String>=["GGUF","MLX","SAFETENSORS","ONNX"]
    static let aliasByPrecision=(shared.precisionAliases ?? [:]).reduce(into:[String:[String]]()) {$0[$1.value,default:[]].append($1.key)}
    static let aliases=shared.capabilities.reduce(into:["图像":"视觉"]) {$0[$1[0].uppercased()]=$1[1]}
    // Do not extract a technical word from free text such as "[trial NVFP4]".
    static func groupMarkers(_ group:Substring,known:(String)->Bool)->[String] {
        let value=group.dropFirst().dropLast().trimmingCharacters(in:.whitespaces)
        if known(value) {return [value]}
        let parts=value.split(whereSeparator:{" ,，、·+|".contains($0)}).map(String.init)
        return parts.count>1 && parts.allSatisfy(known) ? parts:[]
    }
    static func technical(_ word:String)->Bool {
        containers.contains(word.uppercased()) || variantWords.contains(word.lowercased()) || LocalModel.quantization(word,exact:true) != nil
    }
    static let markerGroups = #/[-_.: ]?(\([^()]*\)|\[[^\[\]]*\]|（[^（）]*）|【[^【】]*】)/#
    static func markerWords(_ leaf:String)->Set<String> {
        var words=Set<String>()
        let plain=leaf.lowercased().replacing(markerGroups) { match in
            words.formUnion(groupMarkers(match.1,known:technical))
            return " "
        }
        let normalized = plain.contains("dflash") || plain.contains("eagle") ?
            plain.replacing(#/(^|[-_: .+])(dflash[-_]2|eagle[-_]3)(?![a-z0-9]|\.\d)/#) {
                $0.1 + $0.2.filter{$0 != "-" && $0 != "_"}
            }:plain
        words.formUnion(normalized.split(separator:#/[-_: +]+|\.(?![0-9])/#).map(String.init))
        return words
    }
    static let variants=(shared.variantBadges ?? []).compactMap{row -> (label:String,words:[String])? in
        guard let label=row.first,!label.isEmpty,row.count>1 else{return nil}
        return (label,row.dropFirst().map{$0.lowercased()})
    }
    static let variantWords=Set(variants.flatMap(\.words))
    static let replacements=shared.prefixes.compactMap{pair -> (NSRegularExpression,String)? in
        guard let regex=try? NSRegularExpression(pattern:pair[0],options:.caseInsensitive) else{return nil}
        return (regex,pair[1])
    }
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
    var servicePort:Int?
    var manifestPath:String?
    var manifestDigest:String?
    var separateService:Bool?
    var repository:String?
    var mlxType:String?
    var mlxClasses:[String]?
    var mlxArchitecture:MLXRuntime.Architecture? {mlxType.map{.init(type:$0,classes:mlxClasses ?? [])}}
    var apiEngine:APIEngine?
    var apiOwner:String?
    var engineLabel:APIEngine?
    var legacyAPIUsageID:String?
    var modelName:String?
    var splashDraft:String?
    var ggufArch:String?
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
    var conversationID:String {
        guard let manifestDigest else{return id}
        return localIdentity+"|"+manifestDigest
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

extension LocalModel {
    // Only presentation changes. Paths, service names, preference keys and usage IDs stay raw.
    private static let spellings=ModelRules.names
    private static let titleCache:NSCache<NSString,NSString>={
        let cache=NSCache<NSString,NSString>()
        cache.countLimit=512
        return cache
    }()
    var title:String {displayTitle(badges)}
    static func searchKey(_ value:String)->String {
        value.lowercased().filter{!"-_: ".contains($0)}
    }
    func displayTitle(_ labels:[String])->String {
        // Include visible badges, since hidden features must remain in the title.
        let fields=[name,modelName ?? "",backend.rawValue,modelFormat ?? ""]+labels
        let key=fields.map{"\($0.utf8.count):"+$0}.joined() as NSString
        if let cached=Self.titleCache.object(forKey:key) {return cached as String}
        let result=formattedTitle(labels)
        Self.titleCache.setObject(result as NSString,forKey:key)
        return result
    }
    private static func variantParts(_ value:String)->(base:String,suffix:String) {
        guard let at=value.lastIndex(of:"@"),at != value.startIndex else{return (value,"")}
        let suffix=String(value[value.index(after:at)...])
        let base=String(value[..<at])
        if quantization(suffix,exact:true) != nil {return (base+":"+suffix,"")}
        // Custom aliases are opaque. Format a structured model prefix only.
        return base.contains(where:{"-_: ".contains($0)}) ? (base,String(value[at...])):("",value)
    }
    // Many different models have identical visible badges. Reuse their removal patterns.
    private final class TitlePatterns {
        let plain:NSRegularExpression,full:NSRegularExpression
        init(_ tags:String) throws {
            plain=try NSRegularExpression(pattern:"(?:^|[-_.: +])(?:"+tags+")(?=$|[-_: +]|[.](?![0-9]))",options:.caseInsensitive)
            full=try NSRegularExpression(pattern:"^(?:"+tags+")$",options:.caseInsensitive)
        }
    }
    private static let patternCache:NSCache<NSString,TitlePatterns> = {
        let cache=NSCache<NSString,TitlePatterns>();cache.countLimit=128;return cache
    }()
    private static func titlePatterns(_ labels:[String])->TitlePatterns? {
        guard !labels.isEmpty else{return nil}
        let key=labels.map{"\($0.utf8.count):"+$0}.joined() as NSString
        if let patterns=patternCache.object(forKey:key) {return patterns}
        let words=labels.flatMap { label -> [String] in
            if let size=label.wholeMatch(of:#/FP?(16|32)/#)?.1 {return ["F"+String(size),"FP"+String(size),"FLOAT"+String(size)]}
            if let aliases=ModelRules.aliasByPrecision[label.uppercased()] {return [label]+aliases}
            if let bits=label.wholeMatch(of:#/(?:(?:NV|MX)?FP|NF)(4|8)/#)?.1 {return [label,String(bits)+"BIT"]}
            if label.wholeMatch(of:#/W[248]A(?:16|8|4)/#) != nil {return ["quantized."+label,label]}
            if let pair=label.firstMatch(of:#/^(AWQ|GPTQ|BNB|HQQ|EXL2)_(.+)$/#) {
                var parts=[label,"\(pair.2)_\(pair.1)",String(pair.1),String(pair.2)]
                if let width=pair.2.wholeMatch(of:#/INT([2-8])|([2-8])BIT/#),let bits=width.1 ?? width.2 {
                    parts+=["INT\(bits)","\(bits)BIT"]
                }
                return parts
            }
            let short=Self.compactBadge(label)
            if short != label,short.hasSuffix("BIT") {return [label,short]}
            return ModelRules.variants.first{$0.label.uppercased()==label.uppercased()}?.words ?? [label]
        }
        let tags=words.filter{!$0.isEmpty}.map { label in
            label.replacingOccurrences(of:#"(?i)^(poly|project|infer)(strata|maya|ssd)$"#,with:"$1-$2",options:.regularExpression)
                .replacingOccurrences(of:#"(?i)([2-8])bit(?=$|_)"#,with:"$1-bit",options:.regularExpression)
                .split(whereSeparator:{"-_ ".contains($0)}).map{NSRegularExpression.escapedPattern(for:String($0))}
                .joined(separator:#"[-_ ]?"#)
        }.filter{!$0.isEmpty}.joined(separator:"|")
        guard !tags.isEmpty,let patterns=try? TitlePatterns(tags) else{return nil}
        patternCache.setObject(patterns,forKey:key)
        return patterns
    }
    private func formattedTitle(_ labels:[String])->String {
        let name=modelName ?? self.name
        let start=name.lastIndex(of:"/").map{name.index(after:$0)} ?? name.startIndex
        let (base,suffix)=Self.variantParts(String(name[start...]).replacingOccurrences(of:#"(?i):latest$"#,with:"",options:.regularExpression))
        var raw=base
        if let ext=base.firstMatch(of:#/(?i)\.(gguf|safetensors)$/#),labels.contains(ext.1.uppercased()) {
            raw=base.replacing(#/(?i)(?:-\d{5}-of-\d{5})?\.[^.]+$/#,with:"")
        }
        var text=raw
        if let patterns=Self.titlePatterns(labels) {
            func plain(_ part:Substring)->String {
                let value=String(part)
                return patterns.plain.stringByReplacingMatches(in:value,range:NSRange(value.startIndex...,in:value),withTemplate:"")
            }
            var start=raw.startIndex
            text=""
            for match in raw.matches(of:ModelRules.markerGroups) {
                text+=plain(raw[start..<match.range.lowerBound])
                let visible=ModelRules.groupMarkers(match.1){word in
                    patterns.full.firstMatch(in:word,range:NSRange(word.startIndex...,in:word)) != nil
                }
                if visible.isEmpty {text+=match.0}
                start=match.range.upperBound
            }
            text=(text+plain(raw[start...])).trimmingCharacters(in:CharacterSet(charactersIn:"-_.: "))
        }
        guard !text.isEmpty,suffix.isEmpty || text != raw else{return name}
        // A GGUF header can omit the active parameter count included in its filename.
        if modelName != nil,(backend == .gguf || modelFormat == "GGUF"),
           let active=self.name.firstMatch(of:#/(?i)^(.+\d[bmt])[-_: ]+(a\d+(?:\.\d+)?b)(?=$|[-_.: ])/#),
           Self.searchKey(String(active.1))==Self.searchKey(text) {text+="-"+active.2}
        for (pattern,replacement) in ModelRules.replacements {
            let range=NSRange(text.startIndex...,in:text)
            if let match=pattern.firstMatch(in:text,range:range) {
                let value=pattern.replacementString(for:match,in:text,offset:0,template:replacement)
                text=(text as NSString).replacingCharacters(in:match.range,with:value)
            }
        }
        // Format unfamiliar model slugs, leaving free-form aliases and mixed-case brands alone.
        let structured=text.contains(where:{"-_:".contains($0) || $0.isNumber}) || (text.contains(" ") && text==text.lowercased())
        let groups=text.matches(of:ModelRules.markerGroups)
        var groupIndex=0
        text=text.replacing(#/(^|[-_: ]+)([a-zA-Z0-9]+(?:\.[a-zA-Z0-9]+)*)(?=$|[-_: ])/#) { match in
            while groupIndex<groups.count,groups[groupIndex].range.upperBound<=match.range.lowerBound {groupIndex+=1}
            if groupIndex<groups.count,groups[groupIndex].range.contains(match.range.lowerBound) {return String(match.0)}
            let word=String(match.2), key=word.lowercased()
            let sep=match.1.isEmpty ? "" : (match.1.first==" " ? " ":"-")
            if key.wholeMatch(of:#/(?:\d+x)?\d+(?:\.\d+)?[bmt]|e\d+b/#) != nil {
                return (sep.isEmpty ? "":" ")+word.uppercased().replacingOccurrences(of:"X",with:"x")
            }
            if key.wholeMatch(of:#/[rvkm]?\d+(?:\.\d+)*/#) != nil {return sep+word.uppercased()}
            if key.wholeMatch(of:#/a\d+(?:\.\d+)?b/#) != nil {return (sep.isEmpty ? "":"-")+word.uppercased()}
            if let spelling=Self.spellings[key] {return sep+spelling}
            let family=key.prefix(while:{$0.isLetter})
            let version=key.dropFirst(family.count)
            if let spelling=Self.spellings[String(family)],version.wholeMatch(of:#/\d+(?:\.\d+)*/#) != nil {
                return sep+spelling+String(version)
            }
            if structured,word.wholeMatch(of:#/(?:[a-z]{2,}|[A-Z]{5,})(?:\d+(?:\.\d+)*)?/#) != nil {
                return sep+key.prefix(1).uppercased()+key.dropFirst()
            }
            return String(match.1)+word
        }
        return String(name[..<start])+text+suffix
    }
    static func quantization(_ value:String,exact:Bool=false)->String? {
        guard let precision=ModelRules.precision else{return nil}
        var leaf=exact ? value:String(value.split(whereSeparator:{"/\\".contains($0)}).last ?? "")
        if !exact,leaf.contains(where:{"([（【".contains($0)}) {
            leaf=leaf.replacing(ModelRules.markerGroups) { match in
                ModelRules.groupMarkers(match.1,known:ModelRules.technical).isEmpty ? " ":String(match.0)
            }
        }
        let range=NSRange(leaf.startIndex...,in:leaf)
        guard let result=precision.firstMatch(in:leaf,range:range),!exact || result.range==range,
              let match=Range(result.range,in:leaf) else{return nil}
        let raw=leaf[match].uppercased()
        if let label=ModelRules.shared.precisionAliases?[raw] {return label}
        if let m=raw.firstMatch(of:#/^(?:(UD|GSQ[-_]RCO)[-_])?(I?Q[1-8])[-_]?K(?:[-_]?(X{0,3}[SML]))?$/#) {
            let prefix=m.1.map{$0.replacingOccurrences(of:"_",with:"-")+"-"} ?? ""
            return prefix+String(m.2)+"_K"+(m.3.map{"_"+$0} ?? "")
        }
        if !raw.contains(where:{"- _".contains($0)}),raw.firstMatch(of:#/I?Q[1-8](?:X{1,3}[SML]|NL|CH)$/#)==nil {return raw}
        return raw.replacingOccurrences(of:"[- ]",with:"_",options:.regularExpression)
            .replacingOccurrences(of:"([2-8])_BIT(?=$|_)",with:"$1BIT",options:.regularExpression)
            .replacingOccurrences(of:"^(.+)_(AWQ|GPTQ|EXL2|HQQ|BNB)$",with:"$2_$1",options:.regularExpression)
            .replacingOccurrences(of:"(I?Q[1-8])(X{1,3}[SML]|NL|CH)$",with:"$1_$2",options:.regularExpression)
            .replacingOccurrences(of:"^UD_",with:"UD-",options:.regularExpression)
            .replacingOccurrences(of:"^GSQ_RCO_",with:"GSQ-RCO-",options:.regularExpression)
    }
    // Match the whole quantization so custom labels and engine names stay intact.
    static func compactBadge(_ label:String)->String {
        guard label.firstMatch(of:#/^(?:UD[-_]|GSQ[-_]RCO[-_])?[IT]?Q[1-8]/#) != nil,let quant=quantization(label,exact:true),
              let family=quant.split(separator:"_").first else{return label}
        return String(family).replacingOccurrences(of:#"(^|-)Q([1-8])$"#,with:"$1$2BIT",options:.regularExpression)
    }
    // Combine a method and an independent precision only for recognized pairs.
    private static let methods:Set<String>=["AWQ","GPTQ","BNB","EXL2","HQQ"]
    private static func combinedPrecision(_ x:String,_ y:String)->String? {
        if methods.contains(x) {return quantization(x+"_"+y,exact:true)}
        if methods.contains(y) {return quantization(y+"_"+x,exact:true)}
        let (width,full)=y.hasSuffix("BIT") && y.count==4 ? (y,x):(x,y)
        if let bits=width.wholeMatch(of:#/([2-8])BIT/#)?.1,
           full.firstMatch(of:#/^(?:(?:UD-|GSQ-RCO-)?[IT]?Q|(?:AWQ_|GPTQ_|BNB_|HQQ_)?(?:INT|W|NF|(?:MX|NV)?FP)?)([2-8])(?:_|BIT|A\d+|$)/#)?.1==bits {return full}
        return nil
    }
    fileprivate static func precisionLabel(_ declared:String?,_ named:String?)->String? {
        guard let declared,let named,declared != named else{return declared ?? named}
        if named.hasPrefix(declared+"_") {return named}
        let detailed=declared.replacing(#/_([2-8])BIT(?=_|$)/#,with:{"_INT"+$0.1})
        if detailed==named || named.replacing(#/_([2-8])BIT(?=_|$)/#,with:{"_INT"+$0.1}).hasPrefix(detailed+"_") {return named}
        return combinedPrecision(declared,named) ?? declared
    }
    var badges:[String] {
        // Older cached entries and /api/tags can lack the manifest's runner.
        let mlx = (backend == .ollama || backend == .external) &&
            (modelFormat=="MLX" || (modelFormat==nil && name=="qwen4:35b-a3b-dflash2-nvfp4"))
        var labels=isImage ? (modelFormat.map{[$0]} ?? [])+notes+["SAFETENSORS"]:[mlx ? "MLX":backend.rawValue]
        func add(_ value:String) {
            let label=value.uppercased().replacingOccurrences(of:#"^([2-8])[-_ ]?BIT$"#,with:"$1bit",options:.regularExpression)
            let tag=label=="DFLASH2" ? "DFlash2":label
            if !labels.contains(tag) {labels.append(tag)}
        }
        if let engine=apiEngine ?? engineLabel {add(engine.rawValue)}
        if let modelFormat {add(modelFormat)}
        let useTitle=backend == .compatible || backend == .mlx || modelFormat=="MLX"
        func leaf(_ value:String)->String {Self.variantParts(String(value.split(whereSeparator:{"/\\".contains($0)}).last ?? "")).base}
        let source=leaf((useTitle ? modelName:nil) ?? name)
        let other=modelName.flatMap{$0==name ? nil:leaf(useTitle ? name:$0)}
        var markers=ModelRules.markerWords(source)
        if let other {markers.formUnion(ModelRules.markerWords(other))}
        var hinted=Set<String>()
        for word in detectedTags ?? [] {
            if let label=Self.quantization(word,exact:true) {hinted.insert(label)}
            else {markers.insert(word)}
        }
        if backend != .gguf,markers.contains("mlx") {add("MLX")}
        for token in ["gguf","safetensors","onnx"] where markers.contains(token) {add(token)}
        let declared=notes.first(where:{$0 != "DFlash2"}).map{Self.quantization($0,exact:true) ?? $0}
        let named=Self.quantization(source) ?? other.flatMap{Self.quantization($0)}
        let fallback:String?
        if hinted.count==2,let first=hinted.popFirst(),let second=hinted.first {fallback=Self.combinedPrecision(first,second)}
        else {fallback=hinted.count==1 ? hinted.first:nil}
        let precision=Self.precisionLabel(declared,named ?? fallback)
        if precision != "W4A16_NVFP4",layerPrecisions?.contains("NVFP4")==true {add("NVFP4")}
        else if let precision {add(precision)}
        if !isImage {
            var words=markers
            words.formUnion((capabilities ?? []).map{$0.lowercased()})
            for (label,aliases) in ModelRules.variants where !words.isDisjoint(with:aliases) {add(label)}
        }
        if markers.contains("dflash2") || notes.contains("DFlash2") {add("DFlash2")}
        for label in layerPrecisions ?? [] {add(label)}
        return labels
    }
    // Accept only exact technical declarations. Display tags do not select an engine or enable a capability.
    fileprivate mutating func detectTags(_ info:Object) {
        if let levels=ModelRules.layerPrecisions(info) {layerPrecisions=levels}
        let meta=info["model_info"] as? Object
        var tags=Set(detectedTags ?? []),disabled=Set<String>()
        func add(_ value:Any?) {
            guard let raw=value as? String,raw.utf8.count<=32 else{return}
            let word=raw.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
            if ModelRules.technical(word) {tags.insert(word)}
        }
        let lists:[Any?]=[info["tags"],info["general.tags"],meta?["general.tags"],info["capabilities"]]
        for case let list as [Any] in lists {for value in list.prefix(64) {add(value)}}
        for (key,value) in info["capabilities"] as? Object ?? [:] {
            guard let enabled=Catalog.capabilityFlag(value) else{continue}
            if enabled {add(key)} else {disabled.insert(key.trimmingCharacters(in:.whitespacesAndNewlines).lowercased())}
        }
        if let draft=info["draft"] as? Object,Catalog.capabilityFlag(draft) != false,
           draft["architecture"] as? String=="DFlash2DraftModel" || (draft["architectures"] as? [String])?.contains("DFlash2DraftModel")==true {
            tags.insert("dflash2")
        }
        if let spec=info["speculative_config"] as? Object,Catalog.capabilityFlag(spec) != false,
           let method=spec["method"] as? String,["dflash","dflash2","eagle3","mtp"].contains(method.lowercased()) {add(method)}
        if let runner=(info["runner"] ?? (info["details"] as? Object)?["runner"]) as? String,runner.lowercased()=="mlx" {tags.insert("mlx")}
        if let number=(meta?["general.file_type"] ?? info["general.file_type"]) as? NSNumber,
           CFGetTypeID(number) != CFBooleanGetTypeID(),let index=Int(exactly:number),ModelRules.shared.ggufTypes.indices.contains(index),
           let label=ModelRules.shared.ggufTypes[index] {
            tags.insert("gguf")
            if notes.allSatisfy({$0=="DFlash2"}),Self.quantization(name)==nil {notes.insert(label,at:0)}
        }
        for (_,words) in ModelRules.variants where !disabled.isDisjoint(with:words) {tags.subtract(words)}
        tags.subtract(disabled)
        if !tags.isEmpty || !disabled.isEmpty {detectedTags=tags.sorted()}
    }
    // Only read the denoiser's explicit quantization, never a text encoder or VAE's precision.
    mutating func detectImagePrecision(_ config:Object) {
        guard isImage,notes.isEmpty,Self.quantization(name)==nil else{return}
        var primary=Object()
        primary["quantization"]=config["quantization"]
        primary["quantization_config"]=config["quantization_config"]
        if let level=ModelRules.quantizationLabel(primary) {detectedTags=[level.lowercased()]}
    }
    mutating func readMetadata(_ info:Object) {
        let knownChat=backend == .compatible || backend == .external || backend == .studio || capabilities?.isEmpty==false
        if let values=Catalog.features(info,chatService:knownChat) {capabilities=values}
        let details=info["details"] as? Object
        let quant=info["quantization"] as? Object
        if backend == .ollama || backend == .external {
            if ((info["runner"] ?? details?["runner"]) as? String)?.lowercased()=="mlx" {modelFormat="MLX"}
        }
        let formats:[Any?]=[info["format"],info["model_format"],details?["format"],info["file_type"]]
        if modelFormat != "MLX",let format=formats.compactMap({($0 as? String)?.uppercased()}).first(where:ModelRules.containers.contains) {modelFormat=format}
        let variant=(info["selected_variant"] as? String)?.firstMatch(of:#/@([A-Za-z0-9_.-]{1,24})$/#).flatMap{Self.quantization(String($0.1),exact:true)}
        let levels:[Any?]=[details?["quantization_level"],info["quantization_level"],info["file_type"],quant?["name"],variant]
        if let value=levels.compactMap({$0 as? String}).first(where:{!$0.isEmpty && $0.lowercased() != "unknown" && $0.count<=24 && !ModelRules.containers.contains($0.uppercased())}) {
            notes=[value.uppercased()]+notes.filter{$0=="DFlash2"}
        }else if notes.allSatisfy({$0=="DFlash2"}),let level=ModelRules.quantizationLabel(info) {
            notes.insert(level,at:0)
        }
        detectTags(info)
    }
    var techniques:[String] {techniques(for:badges)}
    func techniques(for badges:[String])->[String] {
        if isImage {return badges.map{$0.uppercased()}}
        var labels=[backend.rawValue.uppercased()]
        if showsPort,let port=servicePort {labels.append("127.0.0.1:\(port)")}
        for label in badges.map({$0.uppercased()}) where !labels.contains(label) {labels.append(label)}
        return labels
    }
    var capabilityLabels:[String] {
        let aliases=ModelRules.aliases,order=ModelRules.shared.capabilityOrder
        let values=(capabilities ?? []).compactMap { value -> String? in
            if !isImage,ModelRules.variants.contains(where:{$0.words.contains(value.lowercased())}) {return nil}
            return aliases[value.uppercased().replacingOccurrences(of:"-",with:"_")] ?? value.uppercased()
        }
        var labels=order.filter{values.contains($0)}
        for value in values where !labels.contains(value) {labels.append(value)}
        return labels
    }
    // Free-form service annotations may include private paths or credentials.
    private static let agentLabels:Set<String> = {
        var values:Set<String>=["MLX","GGUF","ONNX","MFLUX","DIFFUSERS","SD.CPP","SAFETENSORS","DFLASH2","W8A8"]
        values.formUnion(ModelRules.shared.ggufTypes.compactMap{$0?.uppercased()})
        values.formUnion(ModelRules.variants.map{$0.label.uppercased()})
        return values
    }()
    func agentFeatures(_ badges:[String])->[String] {
        let engine=(apiEngine ?? engineLabel)?.rawValue.uppercased(),backend=self.backend.rawValue.uppercased()
        return techniques(for:badges).filter {
            $0==backend || $0==engine || Self.agentLabels.contains($0) || Self.quantization($0,exact:true) != nil
        }
    }
    var menuTitle:String {
        let suffix=showsPort ? servicePort.map{" · 127.0.0.1:\($0)"} ?? "":""
        return name+" · "+backend.rawValue+suffix
    }
}
// Immutable snapshot for the picker. Keep search data out of saved catalogs and model identity.
struct ModelListItem:Identifiable {
    let model:LocalModel
    let id:String
    let title:String
    let features:String
    let inputs:String
    private let keys:[String]
    private let tags:[String]
    private let text:String

    init(_ model:LocalModel) {
        self.model=model
        id=model.id
        let labels=model.badges
        title=model.displayTitle(labels)
        let techniques=model.techniques(for:labels),capabilities=model.capabilityLabels
        features=techniques.joined(separator:" · ")
        inputs=capabilities.isEmpty ? "能力未标明":capabilities.joined(separator:" · ")
        let names=[title,model.name,model.modelName ?? ""]
        let short=techniques.compactMap { full -> String? in
            let badge=LocalModel.compactBadge(full)
            return badge==full ? nil:badge
        }
        let widths=labels.compactMap { label ->String? in
            guard let match=label.firstMatch(of:#/(?i)^(?:(?:AWQ|GPTQ|HQQ|BNB)_)?(?:INT([2-8])|([2-8])BIT|W([248])A(?:4|8|16)|NF4|FP4)(?:_|$)/#) else{return nil}
            return String(match.1 ?? match.2 ?? match.3 ?? "4")+"bit"
        }
        tags=labels.map(LocalModel.searchKey)
        let formats=labels.filter{["W4A16_NVFP4","W4A16_MXFP4"].contains($0)}.map{String($0.dropFirst(6)).lowercased()}
        keys=(names+techniques+short).map(LocalModel.searchKey)+widths+formats
        text=(names+[model.menuTitle]+techniques+capabilities).joined(separator:" ").lowercased()
    }

    static func results(_ rows:[Self],query:String,selectedID:String?)->[Self] {
        let q=query.isEmpty ? "":query.precomposedStringWithCompatibilityMapping.lowercased().replacing(#/\b([1-8])\s+bit\b/#) { "\($0.1)bit" }
        let terms=q.split(whereSeparator:{$0.isWhitespace || $0=="·"}).map { part -> (Self)->Bool in
            let word=String(part),key=LocalModel.searchKey(word)
            if let variant=ModelRules.variants.first(where:{$0.words.contains(word)}) {
                let label=LocalModel.searchKey(variant.label)
                return { $0.keys.contains(label) }
            }
            if key=="dflash2" || key=="nvfp4" {return { $0.keys.contains(key) }}
            // Q4 and IQ4 are different families even though one contains the other.
            if key.firstMatch(of:#/^[it]?q[1-8]/#) != nil,LocalModel.quantization(word,exact:true) != nil {
                let prefixes=[key,"ud"+key,"gsqrco"+key]
                return { row in row.tags.contains { value in prefixes.contains(where:value.hasPrefix) } }
            }
            if key.wholeMatch(of:#/[1-8]bit/#) != nil {
                let tags=[key,"ud"+key,"gsqrco"+key]
                return { row in row.keys.contains(where:tags.contains) }
            }
            let alias=ModelRules.aliases[word.uppercased().replacingOccurrences(of:"-",with:"_")]
            return { row in
                (!key.isEmpty && row.keys.contains(where:{$0.contains(key)})) ||
                row.text.contains(word) || alias.map{row.inputs.contains($0)}==true
            }
        }
        var matches=terms.isEmpty ? rows:rows.filter { row in terms.allSatisfy{$0(row)} }
        if let selectedID,let i=matches.firstIndex(where:{$0.id==selectedID}),i>0 {
            let current=matches.remove(at:i)
            matches.insert(current,at:0)
        }
        return matches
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
            var meta=LocalModel(backend:.ollama,name:"")
            guard let data=ggufHeader(file,size:info.st_size),readGGUF(data,size:info.st_size,into:&meta) else{return nil}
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
    fileprivate static func capabilityFlag(_ value:Any?)->Bool? {
        let flag=(value as? Object)?["enabled"] ?? value
        guard let n=flag as? NSNumber,CFGetTypeID(n)==CFBooleanGetTypeID() else{return nil}
        return n.boolValue
    }
    // Inspect only the default and tool templates. Never execute user-supplied Jinja.
    static func chatTemplate(_ value:Any?)->String? {
        if let text=value as? String {return text.contains(where:{!$0.isWhitespace}) ? text:nil}
        var choices=value as? Object ?? [:]
        if let rows=value as? [Any] {
            for case let row as Object in rows.prefix(16) {
                if let name=row["name"] as? String {choices[name]=row["template"]}
            }
        }
        let text=["default","tool_use"].compactMap{choices[$0] as? String}.joined(separator:"\n")
        return text.contains(where:{!$0.isWhitespace}) ? text:nil
    }
    static func features(_ info:Object,chatService:Bool=false)->[String]? {
        func canonical(_ value:String)->String {
            value.trimmingCharacters(in:.whitespacesAndNewlines).lowercased().replacingOccurrences(of:"-",with:"_")
        }
        func strings(_ value:Any?)->[String] {
            (value as? [Any] ?? []).compactMap{($0 as? String).map(canonical)}.filter{!$0.isEmpty}
        }
        var caps=Object()
        for (key,value) in info["capabilities"] as? Object ?? [:] {
            let name=canonical(key)
            if capabilityFlag(caps[name]) != false {caps[name]=value}
        }
        var flags=Set(strings(info["capabilities"])),disabled=Set<String>()
        if flags.isEmpty,info["type"] as? String=="llm" || (info["model_type"] as? String)?.isEmpty==false {flags.insert("completion")}
        if info["vision_config"] is Object {flags.insert("vision")}
        if info["audio_config"] is Object {flags.insert("audio")}
        let template=info["chat_template"] ?? (info["model_info"] as? Object)?["tokenizer.chat_template"] ?? info["tokenizer.chat_template"]
        if let template=chatTemplate(template) {
            flags.insert("completion")
            if template.contains("tools") && template.contains("tool_calls") {flags.insert("tools")}
            if template.contains("enable_thinking") {flags.insert("thinking")}
        }
        for (name,value) in caps {
            if capabilityFlag(value)==true || (name=="reasoning" && (value as? Object).map({$0["enabled"]==nil})==true) {
                flags.insert(name)
            }
        }
        // Only capability-bearing parameters imply support. Never display arbitrary API options.
        let params=strings(info["supported_parameters"])
        for pair in ModelRules.shared.capabilities where pair[1]=="工具" || pair[1]=="思考" {
            if params.contains(pair[0]) {flags.insert(pair[0])}
            if capabilityFlag(caps[pair[0]])==false {disabled.insert(pair[1])}
        }
        // A direct provider declaration takes precedence over a legacy alias.
        if capabilityFlag(caps["tools"])==true {disabled.remove("工具")}
        if capabilityFlag(caps["reasoning"])==true {disabled.remove("思考")}
        let input=[info["input_modalities"],(info["architecture"] as? Object)?["input_modalities"],
                   (info["modalities"] as? Object)?["input"],caps["input"]]
        let declared=input.lazy.map(strings).first{!$0.isEmpty}
        let inputs=declared ?? strings(info["modalities"])
        flags.formUnion(inputs)
        // A reference image for edits does not imply that chat can read images.
        let languageOnly=capabilityFlag(info["language_model_only"])==true
        let listsText=declared?.contains("text")==true
        if languageOnly || capabilityFlag(caps["image"])==false || capabilityFlag(caps["vision"])==false || capabilityFlag(caps["chat_vision"])==false ||
            (listsText && !inputs.contains("image") && !inputs.contains("vision")) {
            disabled.insert("视觉")
        }
        if languageOnly || capabilityFlag(caps["audio"])==false || (listsText && !inputs.contains("audio")) {disabled.insert("音频")}
        if languageOnly || capabilityFlag(caps["video"])==false || (listsText && !inputs.contains("video")) {disabled.insert("视频")}
        // Explicit limits must not be mistaken for omitted service metadata and filled from cache.
        if chatService && !disabled.isEmpty {flags.insert("text")}
        var labels=[String]()
        for pair in ModelRules.shared.capabilities where flags.remove(pair[0]) != nil && !disabled.contains(pair[1]) && !labels.contains(pair[1]) {
            labels.append(pair[1])
        }
        for flag in flags.sorted() where flag.range(of:#"^[a-z][a-z0-9_-]{0,31}$"#,options:.regularExpression) != nil {
            if !ModelRules.containers.contains(flag.uppercased()),!ModelRules.variantWords.contains(flag),
               LocalModel.quantization(flag,exact:true)==nil {labels.append(flag)}
        }
        return labels.isEmpty ? nil:labels
    }

    static func contextLimit(_ info:Object?)->Int? {
        guard let info else{return nil}
        let arch=info["general.architecture"] as? String
        if let arch,let limit=tokenLimit([info[arch+".context_length"]]) {return limit}
        func fields(_ config:Object)->Int? {
            let meta=config["meta"] as? Object
            return tokenLimit(ModelRules.shared.contextFields.map {key in
                key=="meta.n_ctx_train" ? meta?["n_ctx_train"]:config[key]
            })
        }
        // A multimodal wrapper can expose a different limit from its text model.
        if let text=info["text_config"] as? Object,let limit=fields(text) {return limit}
        if arch==nil {
            let keys=info.keys.filter{$0.hasSuffix(".context_length") && $0.split(separator:".").count==2}
            if keys.count==1,let limit=tokenLimit([info[keys[0]]]) {return limit}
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
    // Read a bounded prefix only. Skip metadata by GGUF type, never search arbitrary tokenizer strings.
    static func readGGUF(_ data:Data,size:Int64,into model:inout LocalModel,part:Int=0,total:Int=1)->Bool {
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
                  let tensors=read(UInt64.self),let count=read(UInt64.self),count>0 else{return false}
            // Tokenizer metadata can extend past the bounded prefix of a valid file.
            let partial=tensors>0 && data.count==headerLimit(part) && size>data.count
            let widths=[1,1,2,2,4,4,4,1,0,0,8,8,8]
            var alignment=32
            var contextKey:String?
            var earlyContexts=[String:Int]()
            var hasIndex=false,hasTotal=false
            for _ in 0..<count {
                guard let key=string(),var type=read(UInt32.self) else{return partial}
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
                    guard let value=read(UInt32.self) else{return partial}
                    guard value>0 else{return false}
                    alignment=Int(value)
                    continue
                }
                if key=="general.file_type",type==4,part==0,model.backend == .gguf || model.backend == .ollama {
                    guard let index=read(UInt32.self) else{return partial}
                    if index<ggufTypes.count,let tag=ggufTypes[Int(index)],model.notes.isEmpty,
                       LocalModel.quantization(model.name)==nil {model.notes=[tag]}
                    continue
                }
                if key=="general.name",type==8,part==0,model.backend == .gguf {
                    guard let raw=string() else{return partial}
                    let title=raw.trimmingCharacters(in:.whitespacesAndNewlines)
                    let size=#"(?i)(?:^|[\s_:-])\d+(?:\.\d+)?[bm](?=$|[\s_:-])"#
                    if !title.isEmpty,title.count<=256,title.rangeOfCharacter(from:.controlCharacters)==nil,
                       !title.contains("\u{FFFD}"),
                       title.range(of:#"(?i)^(?:trunk\d*|model|unknown|gguf)$"#,options:.regularExpression)==nil,
                       model.name.range(of:size,options:.regularExpression)==nil || title.range(of:size,options:.regularExpression) != nil {
                        model.modelName=title
                    }
                    continue
                }
                if key=="general.architecture",type==8 {
                    guard let arch=string(),!arch.isEmpty,contextKey==nil,
                          part==0 || model.ggufArch==nil || model.ggufArch==arch,
                          !["clip","bert","nomic-bert","nomic-bert-moe","modernbert","jina-bert","roberta","t5encoder","wavtokenizer-dec"].contains(arch.lowercased()) else{return false}
                    if part==0 {model.ggufArch=arch}
                    let target=arch+".context_length"
                    contextKey=target
                    if let limit=earlyContexts[target] {model.maxContext=limit}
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
                    // GGUF metadata has no ordering guarantee. Wait for the primary architecture.
                    if contextKey==nil {earlyContexts[key]=Int(n)}
                    else {model.maxContext=Int(n)}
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
                    let collect=part==0 && key=="general.tags"
                    var tags=[String]()
                    for index in 0..<length {
                        guard let n=read(UInt64.self),n<=bytes.count-offset else{return partial}
                        if collect,index<64,n<=32 {tags.append(String(decoding:bytes[offset..<offset+Int(n)],as:UTF8.self))}
                        offset+=Int(n)
                    }
                    if !tags.isEmpty {model.detectTags(["tags":tags])}
                }else{
                    let width=widths[Int(type)]
                    guard length<=(bytes.count-offset)/width else{return partial}
                    offset+=Int(length)*width
                }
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
    static func ggufHeader(_ url:URL,size knownSize:Int64?=nil,part:Int=0,total:Int=1)->Data? {
        guard let size=knownSize ?? regularSize(url),size>=24,let f=try? FileHandle(forReadingFrom:url) else{return nil}
        defer {try? f.close()}
        guard let data=try? f.read(upToCount:headerLimit(part)),data.count>=24,data.starts(with:"GGUF".utf8),
              [2,3].contains(data[4]),data[5..<8].allSatisfy({$0==0}) else{return nil}
        let tensors=data.withUnsafeBytes{UInt64(littleEndian:$0.loadUnaligned(fromByteOffset:8,as:UInt64.self))}
        let fields=data.withUnsafeBytes{UInt64(littleEndian:$0.loadUnaligned(fromByteOffset:16,as:UInt64.self))}
        let bytes=UInt64(size)-24
        guard fields>0,tensors<=bytes/24,fields<=(bytes-tensors*24)/13 else{return nil}
        // gguf-split can put the vocabulary and split markers alone in the first volume.
        if tensors==0 {
            guard part==0,total>1,size<=32*1024*1024 else{return nil}
            if size>data.count {
                guard let tail=try? f.read(upToCount:Int(size)-data.count),data.count+tail.count==size else{return nil}
                return data+tail
            }
        }
        return data
    }
    static func isRemote(_ info:Object)->Bool {
        ["remote_host","remote_model"].contains{info[$0] != nil && !(info[$0] is NSNull)}
    }
    static func ollamaCompletion(_ info:Object,listing:Bool=true)->Bool {
        guard let caps=info["capabilities"] as? [Any] else{return true}
        return (listing && caps.isEmpty) || caps.contains{($0 as? String)?.lowercased()=="completion"}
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
    private static func nonChatName(_ path:String)->Bool {
        let leaf=path.split(separator:"/").last?.lowercased() ?? ""
        return leaf.firstMatch(of:#/^(?:text[-_]embedding|nomic[-_]embed[-_]text|bge[-_](?:m3|reranker|large|small|base)|qwen3[-_](?:embedding|reranker)|jina[-_](?:embeddings|reranker)|all[-_]minilm|mxbai[-_]embed)(?:$|[-_.: ])/#) != nil
    }
    private static func auxiliaryGGUF(_ path:String)->Bool {
        strataPart(path) || nonChatName(path) || path.range(of:#"(?i)(?:mmproj|dflash2-draft)[^/]*$|(?:^|[/_. -])(?:projection|projector|imatrix|mtp|lora-adapter)(?:[-_. ](?:bf16|f16|fp16|q\d\w*))?(?:-\d{5}-of-\d{5})?\.gguf$"#,options:.regularExpression) != nil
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
            guard volumes.insert(real.path).inserted,localItem(real),!auxiliaryGGUF(real.path),
                  let bytes=regularSize(real),bytes<=Int64.max-fresh.size,let header=ggufHeader(real,size:bytes,part:part,total:total) else{return nil}
            if let previous=headers?.gguf[part],previous.path==real.path,previous.size==bytes,
               previous.total==total,previous.metadata.id==fresh.id,previous.header==header,
               part==0 || previous.metadata.ggufArch==fresh.ggufArch {
                if part==0 {fresh=previous.metadata}
            }else{
                var check=fresh
                guard readGGUF(header,size:bytes,into:&check,part:part,total:total) else{return nil}
                if part==0 {fresh=check}
                if let headers,header.count<=headers.remaining {
                    headers.gguf[part]=(real.path,bytes,total,header,fresh)
                    headers.remaining-=header.count
                }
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
    static func inspectedSnapshot(_ dir:URL,mistral:URL?,headers:SwitchHeaders?=nil)->(mlx:LocalModel,mistral:LocalModel?)? {
        guard localItem(dir.appendingPathComponent("config.json").resolvingSymlinksInPath()) else{return nil}
        let repo=dir.deletingLastPathComponent().lastPathComponent=="snapshots" ? dir.deletingLastPathComponent().deletingLastPathComponent().lastPathComponent : dir.lastPathComponent
        guard let info=MLXRuntime.configuration(in:dir),let type=info["model_type"] as? String,!type.isEmpty else{return nil}
        guard let layout=try? MLXRuntime.validatedLayout(in:dir,config:info,headers:headers) else{return nil}
        let tag=ModelRules.quantizationLabel(info)
        let name=repo.components(separatedBy:"--").last ?? repo
        var model=LocalModel(backend:.mlx,name:name,path:dir.path,notes:tag.map{[$0]} ?? [],size:layout.size,maxContext:contextLimit(info))
        // Only accept a plain repository ID, never an absolute path or a URL from a training machine.
        if name.wholeMatch(of:#/(?i)models?|weights|checkpoint|export|mlx|[a-f0-9]{32,64}/#) != nil {
            for key in ["_name_or_path","name_or_path"] {
                guard let value=info[key] as? String,
                      let match=value.wholeMatch(of:#/(?:[A-Za-z0-9][A-Za-z0-9_.-]{0,95}\/)?([A-Za-z0-9][A-Za-z0-9_.-]{0,191})/#),
                      match.1.contains(where:{$0.isLetter}),match.1.contains(where:{$0.isNumber}),
                      match.1.wholeMatch(of:#/(?i)[a-f0-9]{32,64}/#)==nil else{continue}
                model.modelName=String(match.1)
                break
            }
        }
        model.mlxType=type
        model.mlxClasses=MLXRuntime.classes(info)
        var meta=info
        let tokenizerFile=dir.appendingPathComponent("tokenizer_config.json").resolvingSymlinksInPath()
        let tokenizer=localItem(tokenizerFile) ? dict(tokenizerFile):nil
        let template=chatTemplate(tokenizer?["chat_template"])
        var plainTemplate=tokenizer?["chat_template"] is String ? template:nil
        if template==nil || (mistral != nil && plainTemplate==nil) {
            let file=dir.appendingPathComponent("chat_template.jinja").resolvingSymlinksInPath()
            if localItem(file),let size=regularSize(file),size>0,size<=4*1024*1024 {
                plainTemplate=chatTemplate(try? String(contentsOf:file,encoding:.utf8))
            }
        }
        if let text=template ?? plainTemplate {meta["chat_template"]=text}
        model.readMetadata(meta)
        // A template collection can describe MLX features but cannot qualify a plain mistral.rs launch.
        let variant=layout.plain ? mistral.flatMap{AppleCLI.mistralVariant(model,$0,info,tokenizer,plainTemplate)}:nil
        return (model,variant)
    }
    static func strataModel(_ profile:StrataProfile)->LocalModel {
        LocalModel(backend:profile.backend,name:profile.name,path:profile.file,notes:profile.quant.map{[$0]} ?? [],
                   size:profile.size,maxContext:profile.maxContext,capabilities:profile.vision ? ["文本","视觉"]:["文本"],
                   detectedTags:profile.detectedTags)
    }
    static func files(_ custom:[String],defaults:Bool=true,environment:[String:String]=ProcessInfo.processInfo.environment,
                      userHome:URL=home,useIndex:Bool=true)->[LocalModel] {
        inventory(custom,defaults:defaults,environment:environment,userHome:userHome,useIndex:useIndex).models
    }
    static func inventory(_ custom:[String],defaults:Bool,environment:[String:String],userHome:URL,useIndex:Bool)
        -> (models:[LocalModel],missingStrata:Bool) {
        var found=[LocalModel](), seen=Set<String>()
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
                    guard ollamaCompletion(info) else{continue}
                    var prefix=Array(parts.dropLast(2))
                    if ["registry.ollama.ai","registry.ollama.com","ollama.com"].contains(parts[0]){
                        prefix.removeFirst()
                        if prefix==["library"] {prefix=[]}
                    }
                    let tag=(prefix+[parts[parts.count-2]]).joined(separator:"/")+":"+parts.last!
                    guard isLocal(tag,info),isLocal(tag,manifest) else{continue}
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
                add(model)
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
    static func supportsChat(_ item:Object)->Bool {
        func canonical(_ value:String)->String {
            value.lowercased().replacingOccurrences(of:"_",with:"-")
        }
        func excluded(_ value:String)->Bool {
            ModelRules.shared.nonChatTasks?.contains(canonical(value))==true
        }
        if let state=status(item),["failed","error"].contains(state) {return false}
        if ["type","task"].contains(where:{(item[$0] as? String).map(excluded)==true}) {return false}
        let outputs=[(item["architecture"] as? Object)?["output_modalities"],item["output_modalities"],
                     (item["modalities"] as? Object)?["output"],(item["capabilities"] as? Object)?["output"]]
        let output=outputs.compactMap{$0 as? [Any]}.first{!$0.isEmpty}
        if let output,!output.contains(where:{($0 as? String)?.lowercased()=="text"}) {return false}
        let active=(item["capabilities"] as? [Any])?.compactMap{$0 as? String} ??
            (item["capabilities"] as? Object)?.compactMap{capabilityFlag($0.value)==true ? $0.key:nil} ?? []
        // A text prompt or a vision input is not evidence that a media worker can answer chats.
        if (output==nil && active.contains(where:excluded)) ||
            (item["id"] as? String).map(nonChatName)==true {
            let hints=[item["type"],item["task"]].compactMap{$0 as? String}+active
            return hints.contains{ModelRules.shared.chatHints?.contains(canonical($0))==true}
        }
        return true
    }
    static func serviceModels(_ kind:Backend,_ listing:Object?,previous:[LocalModel]=[],engines:[Int:APIEngine]=[:])->[LocalModel] {
        let key=kind == .studio ? "key":kind == .compatible ? "id":"name"
        let prior=Dictionary(grouping:previous.filter{$0.backend==kind},by:\.name)
        var seen=Set<String>(), found=[LocalModel]()
        let rows=listing?["models"] as? [Object] ?? []
        var ids=[Int:Set<String>]()
        if kind == .compatible {
            for item in rows where item["alias_of"]==nil {
                if let port=item["servicePort"] as? Int,let id=item["id"] as? String {ids[port,default:[]].insert(id)}
            }
        }
        for item in rows {
            let field=kind == .external && (item[key]==nil || item[key] is NSNull) ? "model":key
            guard let name=item[field] as? String,name.count<=512,isLocal(name,item),
                  item["owned_by"] as? String != "glimmer" else{continue}
            let port=item["servicePort"] as? Int
            let bytes=item[kind == .studio ? "size_bytes":"size"] as? Int64 ?? 0
            if kind == .studio && item["type"] as? String != "llm" {continue}
            if kind == .compatible {
                guard let port,(1024...65535).contains(port) else{continue}
                if let object=item["object"],!(object is NSNull),object as? String != "model" {continue}
                guard supportsChat(item) else{continue}
                // Apple Basalt lists its entire cache but sends generation to the loaded model.
                if engines[port] == .basalt || item["owned_by"] as? String=="basalt" {
                    if item["is_loaded"] as? Bool == false {continue}
                    if name.hasPrefix("claude-local/"),item["is_loaded"] as? Bool != true {continue}
                }
                if engines[port] == .splash || item["owned_by"] as? String=="splash",
                   let root=item["root"] as? String,root != name,ids[port]?.contains(root)==true {continue}
                if let alias=item["alias_of"] as? String,
                   engines[port]?.strataFamily == true || ["strata","polystrata","projectmaya"].contains(item["owned_by"] as? String ?? "") || ids[port]?.contains(alias)==true {continue}
            }
            if kind == .external {
                guard bytes>0,ollamaCompletion(item) else{continue}
            }
            guard seen.insert("\(port ?? 0)|"+name).inserted else{continue}
            var model=LocalModel(backend:kind,name:name,size:bytes,maxContext:contextLimit(item),servicePort:port)
            if kind == .compatible,let port {
                model.serviceContext=tokenLimit([item["context_length"],(item["meta"] as? Object)?["n_ctx"],item["max_model_len"]])
                // Model IDs can be full paths or HF snapshot hashes. Keep the exact ID for inference.
                if name.hasPrefix("/") || name.lowercased().hasSuffix(".gguf") {
                    let parts=name.split(separator:"/")
                    var title=String(parts.last ?? "")
                    if parts.count>=3,parts[parts.count-2]=="snapshots",parts[parts.count-3].hasPrefix("models--") {
                        title=String(parts[parts.count-3]).components(separatedBy:"--").last ?? title
                    }
                    title=title.replacingOccurrences(of:#"(?i)(?:-\d{5}-of-\d{5})?\.gguf$"#,with:"",options:.regularExpression)
                    if !title.isEmpty {model.modelName=title}
                }
                model.apiEngine=engines[port]
                let owner=item["owned_by"] as? String ?? ""
                // Manually pinned endpoints stay bound to their port. An owner hint is for display only.
                let supported:[APIEngine]=[.polyStrata,.projectMaya,.inferSSD,.basaltAda,.mistralrs]
                if model.apiEngine==nil,owner.utf8.count<=64 {
                    let key=LocalModel.searchKey(owner)
                    model.engineLabel=key=="mistralrs" ? .mistralrs:supported.first{LocalModel.searchKey($0.rawValue)==key}
                }
                if let engine=model.apiEngine ?? model.engineLabel,supported.contains(engine),
                   let title=item["display_name"] as? String,title.count<=256,isLocal(title,[:]) {model.modelName=title}
                if (model.apiEngine == .basalt || owner=="basalt"),item["is_loaded"] as? Bool == true {
                    if let label=item["display_name"] as? String,!label.isEmpty,label.count<=512,isLocal(label,[:]) {model.modelName=label}
                    if let active=tokenLimit([item["context_window"]]) {
                        model.serviceContext=active
                        if model.maxContext==nil {model.maxContext=active}
                    }
                }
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
                if model.detectedTags==nil {model.detectedTags=cached.detectedTags}
                if model.layerPrecisions==nil {model.layerPrecisions=cached.layerPrecisions}
                if model.modelFormat==nil {model.modelFormat=cached.modelFormat}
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
        if !(tokenizer["chat_template"] is String) {
            item.capabilities=Catalog.features(info.merging(["chat_template":plainTemplate]){_,v in v})
        }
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
                             maxContext:source.maxContext,capabilities:source.capabilities)
        model.modelName=source.modelName
        model.modelFormat=source.backend.rawValue
        model.detectedTags=source.detectedTags
        model.layerPrecisions=source.layerPrecisions
        if let draft {
            model.splashDraft=draft
            if !(family(source) ?? "").hasPrefix("Muse-") {model.notes.append("DFlash2")}
            if source.backend == .gguf {model.capabilities=["文本"]}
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
        let vision=["gguf","safetensors"].contains(record["vision_format"] as? String ?? "")
        let limit=Catalog.contextLimit(dict(dir.appendingPathComponent("config.json")))
        let notes=name.lowercased().contains("muse-glimmer") ? []:["DFlash2"]
        return LocalModel(backend:.splash,name:name,path:link.path,notes:notes,size:size,maxContext:limit.map{min($0,1048576)},
                          capabilities:vision ? ["文本","视觉"]:["文本"],modelFormat:format=="gguf" ? "GGUF":"MLX")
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
        return (variant(raw,kind,path),runtime)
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
    }

    static func classes(_ config:Object)->[String] {
        if let single=config["architectures"] as? String {return [single]}
        return config["architectures"] as? [String] ?? []
    }

    private typealias Launcher=(file:URL,root:URL)
    private static func server(in bin:URL)->Launcher? {
        let file=bin.appendingPathComponent("mlx_lm.server")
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

    private static func virtualServer(in root:URL)->Launcher? {
        guard fm.isReadableFile(atPath:root.appendingPathComponent("pyvenv.cfg").path) else{return nil}
        return server(in:root.appendingPathComponent("bin"))
    }

    // Only a user-selected project may supply a .venv. Never look beside downloaded weights.
    static func projectEnvironment(in folder:URL)->URL? {
        [folder,folder.appendingPathComponent(".venv"),folder.appendingPathComponent("venv")].first{virtualServer(in:$0) != nil}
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
    private static func modules(in root:URL,matching types:Set<Architecture>)->Set<Architecture> {
        var names=Set<Architecture>()
        let lib=root.appendingPathComponent("lib")
        var sites=[lib.appendingPathComponent("python/site-packages")]
        for name in (try? fm.contentsOfDirectory(atPath:lib.path)) ?? [] where name.hasPrefix("python3.") {
            sites.append(lib.appendingPathComponent(name+"/site-packages"))
        }
        for site in sites {
            let package=site.appendingPathComponent("mlx_lm")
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
        var checked=Set<String>()
        func match(_ launcher:Launcher) {
            guard checked.insert(launcher.root.resolvingSymlinksInPath().path).inserted else{return}
            for name in modules(in:launcher.root,matching:types) where result[name]==nil {result[name]=launcher.file}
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
    static func validatedLayout(in folder:URL,config:Object,headers:Catalog.SwitchHeaders?)throws->(size:Int64,plain:Bool) {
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
        var packedKeys=Set<String>()
        for shard in shards {
            try Task.checkCancellation()
            let bytes=size(shard)
            guard bytes>0,bytes<=Int64.max-total,
                  let shardInfo=tensorInfo(in:folder.appendingPathComponent(shard),bytes:bytes,headers:headers),!shardInfo.names.isEmpty else{throw invalid}
            plain = plain && shardInfo.plain
            for key in shardInfo.names {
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
        return (total,plain && packedKeys.isEmpty)
    }

    static func resolve(_ model:LocalModel,preferredEnvironment:String?=nil,
                        environment:[String:String]=ProcessInfo.processInfo.environment,userHome:URL=home,
                        headers:Catalog.SwitchHeaders?=nil) throws -> URL {
        let folder=URL(fileURLWithPath:model.path,isDirectory:true)
        guard model.path.hasPrefix("/"),let config=configuration(in:folder),
              let type=config["model_type"] as? String else {
            throw Issue("无法读取 MLX 配置，请检查模型目录。")
        }
        _=try validatedSize(in:folder,config:config,headers:headers)
        let architecture=Architecture(type:type,classes:classes(config))
        guard let engine=engines(for:[architecture],preferredEnvironment:preferredEnvironment,
                                 environment:environment,userHome:userHome)[architecture] else {
            throw Issue("未找到支持此架构的 MLX 引擎。")
        }
        return engine
    }
}
