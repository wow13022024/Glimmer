import Foundation

// Source tests run from the project root. An installed app only reads its bundled rules.
struct ModelRules:Decodable {
    let spellings:[String]
    let prefixes:[[String]]
    let capabilities:[[String]]
    let capabilityOrder:[String]
    let nonChatTasks:Set<String>?
    let nonChatNames:[String]?
    let ggufAuxiliaryPattern:String?
    let chatHints:Set<String>?
    let engineIdentifiers:Set<String>?
    let engineBuildSuffix:String?
    let languageLayerPattern:String?
    let ggufVisionProjectors:[String:String]?
    let engineTasks:Set<String>?
    let variantBadges:[[String]]?
    let ablationPattern:String?
    let precisionAliases:[String:String]?
    let weightWidth:String?
    let quantization:[String]
    let ggufTypes:[String?]
    let nonTextContextPrefixes:Set<String>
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
            return Self(spellings:[],prefixes:[],capabilities:[],capabilityOrder:[],nonChatTasks:nil,nonChatNames:nil,ggufAuxiliaryPattern:nil,chatHints:nil,engineIdentifiers:nil,engineBuildSuffix:nil,languageLayerPattern:nil,ggufVisionProjectors:nil,engineTasks:nil,
                        variantBadges:nil,ablationPattern:nil,precisionAliases:nil,weightWidth:nil,quantization:[],ggufTypes:[],
                        nonTextContextPrefixes:[],contextFields:[],inferSSDArchitectures:nil,mistralrsArchitectures:nil,videoSizes:nil)
        }
        return rules
    }()
    static let names=shared.spellings.reduce(into:[String:String]()) {$0[$1.lowercased()]=$1}
    private static let engineBuild=shared.engineBuildSuffix.flatMap{try? NSRegularExpression(pattern:$0)}
    // Only a known engine can carry a binary build suffix. Keep model IDs and repository owners intact.
    static func isEngineName(_ value:String)->Bool {
        guard let leaf=value.split(whereSeparator:{$0=="/" || $0=="\\"}).last else{return false}
        var key=leaf.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()
        if key.hasSuffix(":latest") {key.removeLast(7)}
        if let suffix=[".exe",".app",".py"].first(where:key.hasSuffix) {key.removeLast(suffix.count)}
        func known(_ name:String)->Bool {shared.engineIdentifiers?.contains(name.filter{!".-_ ".contains($0)})==true}
        if known(key) {return true}
        guard key.utf16.count<=256,let match=engineBuild?.firstMatch(in:key,range:NSRange(key.startIndex...,in:key)),
              let suffix=Range(match.range,in:key) else{return false}
        return known(String(key[..<suffix.lowerBound]))
    }
    // Compile once for all catalog entries. A decimal version such as Q4.1 is not Q4.
    static let precision:NSRegularExpression? = {
        guard !shared.quantization.isEmpty else{return nil}
        let pattern="(?<![a-z0-9])(?:"+shared.quantization.joined(separator:"|")+")(?![a-z0-9]|[.][0-9])"
        return try? NSRegularExpression(pattern:pattern,options:.caseInsensitive)
    }()
    // A W4A16 export indexes its weights as 4bit. IQ/TQ, activation bits and BPW stay distinct.
    private static let widthPattern=shared.weightWidth.flatMap{try? NSRegularExpression(pattern:$0,options:.caseInsensitive)}
    static func weightAlias(_ label:String)->String? {
        guard let match=widthPattern?.firstMatch(in:label,range:NSRange(label.startIndex...,in:label)),match.numberOfRanges>1,
              let bits=Range(match.range(at:1),in:label),LocalModel.quantization(label,exact:true) != nil else{return nil}
        return String(label[bits])+"BIT"
    }
    // Omni keeps its language model under the thinker. Never use the vision, audio or talker config.
    static func textConfigs(_ config:Object)->[Object] {
        let thinker=config["thinker_config"] as? Object
        return [config["text_config"],thinker?["text_config"]].compactMap{$0 as? Object}
    }
    // Shared display metadata. Runtime eligibility is validated independently by each engine.
    static func quantizationLabel(_ config:Object)->String? {
        for scope in [config]+textConfigs(config) {
            let primary=quantSpec(scope["quantization"])
            let detail=quantSpec(scope["quantization_config"])
            if let label=LocalModel.precisionLabel(primary?.uppercased(),detail) {
                return label==primary?.uppercased() ? primary:label
            }
        }
        return nil
    }
    // Only explicit precision fields may carry custom labels. file_type often describes a container.
    static func metadataPrecision(_ info:Object,allowConfig:Bool)->String? {
        func field(_ value:Any?)->String? { (value as? String)?.trimmingCharacters(in:.whitespacesAndNewlines) }
        let details=info["details"] as? Object,quant=info["quantization"] as? Object
        let levels=[details?["quantization_level"],info["quantization_level"],quant?["name"]]
        let explicit=levels.compactMap(field).first {
            !$0.isEmpty && $0.utf16.count<=24 && $0.lowercased() != "unknown" &&
            $0.rangeOfCharacter(from:.controlCharacters)==nil && !containers.contains($0.uppercased())
        }
        let file=field(info["file_type"]).flatMap { $0.utf16.count<=24 ? LocalModel.quantization($0,exact:true):nil }
        let variant=field(info["selected_variant"])?.firstMatch(of:#/@([A-Za-z0-9_.-]{1,24})$/#).flatMap{LocalModel.quantization(String($0.1),exact:true)}
        let label=explicit.map{LocalModel.quantization($0,exact:true) ?? $0.uppercased()}
        guard let declared=LocalModel.precisionLabel(label,file ?? variant) else{return allowConfig ? quantizationLabel(info):nil}
        return LocalModel.precisionLabel(declared,quantizationLabel(info))
    }
    private static func quantSpec(_ value:Any?)->String? {
        if let name=value as? String {return LocalModel.quantization(name,exact:true)}
        guard let q=value as? Object else{return nil}
        let algorithm=(q["quantization"] as? Object)?["quant_algo"] ?? q["quant_algo"]
        let source=algorithm ?? q["mode"] ?? q["quant_method"] ?? q["name"]
        let mode=(source as? String)?.trimmingCharacters(in:.whitespacesAndNewlines).lowercased() ?? ""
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
    private static let languageLayer=shared.languageLayerPattern.flatMap{try? NSRegularExpression(pattern:$0)}
    static func layerPrecisions(_ config:Object)->[String]? {
        // MLX may publish a default mode and a separate per-layer declaration together.
        for (index,scope) in ([config]+textConfigs(config)).enumerated() {
            var layers:[String]?
            for case let q as Object in [scope["quantization"],scope["quantization_config"]] {
                let settings=q["quantization"] as? Object ?? q
                layers=mixedLayers(settings,allowInline:true)
                if layers != nil {break}
            }
            guard let result=layers ?? mixedLayers(scope) else{continue}
            // A nested map may refine an explicit export label, never contradict it.
            if index>0,let label=metadataPrecision(config,allowConfig:false),
               !result.contains(where:{LocalModel.precisionLabel(label,$0) != label || LocalModel.precisionLabel($0,label)==label}) {return nil}
            return result
        }
        return nil
    }
    private static func mixedLayers(_ settings:Object,allowInline:Bool=false)->[String]? {
        // MLX stores per-layer overrides alongside the default mode. ModelOpt nests them.
        let inline=settings["quant_algo"] as? String != "MIXED_PRECISION"
        guard !inline || allowInline,
              let layers=inline ? settings:settings["quantized_layers"] as? Object,layers.count<=65536 else{return nil}
        var formats=Set<String>()
        for (key,value) in layers {
            guard let raw=(value as? Object)?[inline ? "mode":"quant_algo"] as? String,raw.utf8.count<=32,
                  key.utf8.count<=256,languageLayer?.firstMatch(in:key,range:NSRange(key.startIndex...,in:key)) != nil else{continue}
            formats.insert(raw.uppercased()=="W4A16_NVFP4" ? "NVFP4":raw.uppercased())
            if formats.count>16 {return nil}
        }
        var known=Set(formats.compactMap{LocalModel.quantization($0,exact:true)})
        guard !known.isEmpty else{return nil}
        if inline,let mode=settings["mode"] as? String,mode.utf8.count<=32,
           let label=LocalModel.quantization(mode,exact:true) {known.insert(label)}
        return known.count<=16 ? known.sorted():nil
    }

    static let containers:Set<String>=["GGUF","MLX","SAFETENSORS","ONNX"]
    static let aliasByPrecision=(shared.precisionAliases ?? [:]).reduce(into:[String:[String]]()) {$0[$1.value,default:[]].append($1.key)}
    static let aliases=shared.capabilities.reduce(into:["图像":"视觉"]) {$0[$1[0].uppercased()]=$1[1]}
    // Do not extract a technical word from free text such as "[trial NVFP4]".
    static func groupMarkers(_ group:Substring,known:(String)->Bool)->[String] {
        // Keep "3.5 bit" together before splitting a list. A comma still separates two distinct words.
        let value=group.dropFirst().dropLast().trimmingCharacters(in:.whitespaces)
            .replacing(#/(?i)([0-9])\s+bits?(?=$|[\s,，、·+|])/#) {String($0.1)+"bit"}
        if known(value) {return [value]}
        let parts=value.split(whereSeparator:{$0.isWhitespace || ",，、·+|".contains($0)}).map(String.init)
        return parts.count>1 && parts.allSatisfy(known) ? parts:[]
    }
    // Require both boundaries so a brand, owner or version cannot become an ablation tag.
    private static let ablation=shared.ablationPattern.flatMap {
        try? NSRegularExpression(pattern:"(?<![^-_.: +])"+$0+"(?=$|[-_: +]|[.](?![0-9]))",options:.caseInsensitive)
    }
    static func normalizeVariant(_ value:String)->String {
        guard let ablation,value.contains(where:{$0.isNumber}) else{return value}
        return ablation.stringByReplacingMatches(in:value,range:NSRange(value.startIndex...,in:value),withTemplate:"abliterated")
    }
    static func technical(_ word:String)->Bool {
        containers.contains(word.uppercased()) || variantWords.contains(normalizeVariant(word.lowercased())) || LocalModel.quantization(word,exact:true) != nil
    }
    static let markerGroups = #/[-_.: ]?(\([^()]*\)|\[[^\[\]]*\]|（[^（）]*）|【[^【】]*】)/#
    static func markerWords(_ leaf:String)->Set<String> {
        var words=Set<String>()
        let plain=leaf.lowercased().replacing(markerGroups) { match in
            words.formUnion(groupMarkers(match.1,known:technical).map(normalizeVariant))
            return " "
        }
        let normalized = plain.contains("dflash") || plain.contains("eagle") ?
            plain.replacing(#/(^|[-_: .+])(dflash[-_]2|eagle[-_]3)(?![a-z0-9]|\.\d)/#) {
                $0.1 + $0.2.filter{$0 != "-" && $0 != "_"}
            }:plain
        words.formUnion(normalizeVariant(normalized).split(separator:#/[-_: +]+|\.(?![0-9])/#).map(String.init))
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

extension LocalModel {
    // A cold launch can fill in an unknown size before the next queued client is admitted.
    func matchesSource(of requested:LocalModel)->Bool {
        id==requested.id && path==requested.path && servicePort==requested.servicePort && apiOwner==requested.apiOwner &&
            manifestDigest==requested.manifestDigest && manifestPath==requested.manifestPath &&
            imagePipeline==requested.imagePipeline && (requested.size==0 || size==requested.size)
    }

    // Port scoping can change the catalog ID when a second server announces the same name.
    func sameEndpoint(as other:LocalModel)->Bool {
        servicePort != nil && servicePort==other.servicePort && backend==other.backend && name==other.name &&
            apiOwner==other.apiOwner && apiEngine==other.apiEngine
    }

    func refreshingDisplay(from fresh:LocalModel,confirmedRevision:Bool=false)->LocalModel {
        guard ggufProjector==fresh.ggufProjector else{return self}
        var model=self
        if (backend == .compatible || confirmedRevision),sameEndpoint(as:fresh) {
            // A confirmed revision supersedes every old capability. Omitted fields alone do not.
            let changed=fresh.replacesWeights(digest:manifestDigest,bytes:size)
            if changed || confirmedRevision {
                model=fresh
                model.separateService=separateService
                model.legacyAPIUsageID=legacyAPIUsageID
                return model
            }
            model.manifestDigest=manifestDigest ?? fresh.manifestDigest
            if size==0 {model.size=fresh.size}
        }else if size != fresh.size || !matchesSource(of:fresh) {return self}
        // A busy API may report just the wire ID. Its missing fields are not a rename.
        let remote=backend == .compatible || backend == .studio || backend == .external
        model.modelName=fresh.modelName ?? (remote ? modelName:nil)
        if !remote || fresh.reasoningLevels != nil {
            model.reasoningLevels=fresh.reasoningLevels
            model.defaultReasoningLevel=fresh.defaultReasoningLevel
        }
        if remote {
            model.capabilities=fresh.capabilities ?? capabilities
            model.maxContext=fresh.maxContext ?? maxContext
            model.serviceContext=fresh.serviceContext ?? serviceContext
        }
        if remote,fresh.modelFormat==nil,fresh.notes.isEmpty,fresh.detectedTags==nil,
           fresh.layerPrecisions==nil,fresh.engineLabel==nil {return model}
        model.engineLabel=fresh.engineLabel
        model.notes=fresh.notes
        model.detectedTags=fresh.detectedTags
        model.layerPrecisions=fresh.layerPrecisions
        model.modelFormat=fresh.modelFormat
        return model
    }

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
        // Cache by all identified features, independent of how many badges fit in the window.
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
            // A dot between digits is part of the value, even when metadata reports a different width.
            plain=try NSRegularExpression(pattern:"(?:^|[-_: +]|(?<![0-9])[.]|[.](?![0-9]))(?:"+tags+")(?=$|[-_: +]|[.](?![0-9]))",options:.caseInsensitive)
            full=try NSRegularExpression(pattern:"^(?:"+tags+")$",options:.caseInsensitive)
        }
    }
    private static let patternCache:NSCache<NSString,TitlePatterns> = {
        let cache=NSCache<NSString,TitlePatterns>();cache.countLimit=128;return cache
    }()
    fileprivate static func precisionSuffix(_ label:String)->String? {
        ["W4A16_NVFP4","W4A16_MXFP4"].contains(label) ? String(label.dropFirst(6)):nil
    }
    private static func titlePatterns(_ labels:[String])->TitlePatterns? {
        guard !labels.isEmpty else{return nil}
        let key=labels.map{"\($0.utf8.count):"+$0}.joined() as NSString
        if let patterns=patternCache.object(forKey:key) {return patterns}
        let words=labels.flatMap { label -> [String] in
            if let size=label.wholeMatch(of:#/FP?(16|32)/#)?.1 {return ["F"+String(size),"FP"+String(size),"FLOAT"+String(size)]}
            if label.wholeMatch(of:#/(?i)[1-8]\.\d+bit/#) != nil {return [label,label+"s"]}
            if let aliases=ModelRules.aliasByPrecision[label.uppercased()] {return [label]+aliases}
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
        let widths=labels.compactMap(ModelRules.weightAlias)
        let formats=labels.compactMap(precisionSuffix)
        var tags=(words+widths+formats).filter{!$0.isEmpty}.map { label in
            label.replacingOccurrences(of:#"(?i)^(poly|project|infer)(strata|maya|ssd)$"#,with:"$1-$2",options:.regularExpression)
                .replacingOccurrences(of:#"(?i)([0-9])(bits?)(?=$|_)"#,with:"$1-$2",options:.regularExpression)
                .split(whereSeparator:{"-_ ".contains($0)}).map{NSRegularExpression.escapedPattern(for:String($0))}
                .joined(separator:#"[-_ ]?"#)
        }.filter{!$0.isEmpty}.joined(separator:"|")
        if words.contains("abliterated"),let pattern=ModelRules.shared.ablationPattern {tags=pattern+"|"+tags}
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
        let leaf=exact ? value:quantizationLeaf(value)
        let range=NSRange(leaf.startIndex...,in:leaf)
        guard let result=ModelRules.precision?.firstMatch(in:leaf,range:range),!exact || result.range==range,
              let match=Range(result.range,in:leaf) else{return nil}
        return precisionName(leaf[match])
    }
    private static func quantizationLeaf(_ value:String)->String {
        var leaf=String(value.split(whereSeparator:{"/\\".contains($0)}).last ?? "")
        if leaf.contains(where:{"([（【".contains($0)}) {
            leaf=leaf.replacing(ModelRules.markerGroups) { match in
                "["+ModelRules.groupMarkers(match.1,known:ModelRules.technical).joined(separator:",")+"]"
            }
        }
        return leaf
    }
    private static func namedPrecisions(_ value:String)->[String] {
        let leaf=quantizationLeaf(value)
        var result=[String]()
        next: for match in ModelRules.precision?.matches(in:leaf,range:NSRange(leaf.startIndex...,in:leaf)) ?? [] {
            guard let range=Range(match.range,in:leaf) else{continue}
            let label=precisionName(leaf[range])
            if result.contains(label) {continue}
            for i in result.indices {
                if let combined=combinedPrecision(result[i],label) {
                    result[i]=combined
                    continue next
                }
            }
            result.append(label)
        }
        return result
    }
    private static func precisionName(_ value:Substring)->String {
        let raw=value.uppercased()
        if let label=ModelRules.shared.precisionAliases?[raw] {return label}
        if let width=raw.wholeMatch(of:#/([1-8]\.\d+)[-_ ]?BITS?/#)?.1 {return String(width)+"BIT"}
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
        if precisionSuffix(x)==y {return x}
        if precisionSuffix(y)==x {return y}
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
        var labels=isImage ? (modelFormat.map{[$0]} ?? [])+notes+["SAFETENSORS"]:[backend.rawValue]
        func add(_ value:String) {
            let label=value.uppercased().replacingOccurrences(of:#"^([2-8]|[1-8]\.\d+)[-_ ]?BIT$"#,with:"$1bit",options:.regularExpression)
            let tag=label=="DFLASH2" ? "DFlash2":label
            if !labels.contains(tag) {labels.append(tag)}
        }
        if let engine=apiEngine ?? engineLabel {
            if backend == .compatible && engine == .splash {labels.insert(engine.rawValue,at:0)}
            else {add(engine.rawValue)}
        }
        if mlx {add("MLX")}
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
            else {markers.insert(ModelRules.normalizeVariant(word))}
        }
        if backend != .gguf,markers.contains("mlx") {add("MLX")}
        for token in ["gguf","safetensors","onnx"] where markers.contains(token) {add(token)}
        let declared=notes.first(where:{$0 != "DFlash2"}).map{Self.quantization($0,exact:true) ?? $0}
        var names=Self.namedPrecisions(source)
        if names.isEmpty,let other {names=Self.namedPrecisions(other)}
        let named=names.first
        let fallback:String?
        if hinted.count==2,let first=hinted.popFirst(),let second=hinted.first {fallback=Self.combinedPrecision(first,second)}
        else {fallback=hinted.count==1 ? hinted.first:nil}
        let precision=Self.precisionLabel(declared,named ?? fallback)
        var layers=layerPrecisions ?? []
        // Older MLX catalog entries only saved the default mode, not the layer overrides.
        if layers.isEmpty,labels.contains("MLX"),declared=="MXFP8",
           names.contains("NVFP4") || names.contains("W4A16_NVFP4") {layers=["NVFP4","MXFP8"]}
        if layers.isEmpty,declared==nil,names.count>1 {layers=names}
        // Keep W4A16 when present in the name, but never repeat the NVFP4 badge.
        let detailed=layers.contains("NVFP4") && (named=="W4A16_NVFP4" || precision=="W4A16_NVFP4")
        let match=named.flatMap { name in
            layers.first{$0==name || (name.wholeMatch(of:#/[2-8]BIT/#) != nil && Self.combinedPrecision(name,$0)==$0)}
        }
        if detailed {add("W4A16_NVFP4")}
        else if let match {add(match)}
        else if layers.contains("NVFP4") {add("NVFP4")}
        else if let precision {add(precision)}
        for label in layers where !detailed || label != "NVFP4" {add(label)}
        if !isImage {
            var words=markers
            words.formUnion((capabilities ?? []).map{ModelRules.normalizeVariant($0.lowercased())})
            for (label,aliases) in ModelRules.variants where !words.isDisjoint(with:aliases) {add(label)}
        }
        if markers.contains("dflash2") || notes.contains("DFlash2") {add("DFlash2")}
        return labels
    }
    // Accept only exact technical declarations. Display tags do not select an engine or enable a capability.
    mutating func detectTags(_ info:Object) {
        if let levels=ModelRules.layerPrecisions(info) {layerPrecisions=levels}
        let meta=info["model_info"] as? Object
        let lists:[Any?]=[info["tags"],info["general.tags"],meta?["general.tags"]]
        // A service can explicitly retract its tags. Omitted fields are partial updates.
        let replace=backend == .external && lists.contains{$0 is [Any]}
        var tags=Set((replace ? []:detectedTags ?? []).map(ModelRules.normalizeVariant)),disabled=Set<String>()
        func add(_ value:Any?) {
            guard let raw=value as? String,raw.utf8.count<=32 else{return}
            let word=ModelRules.normalizeVariant(raw.trimmingCharacters(in:.whitespacesAndNewlines).lowercased())
            if ModelRules.technical(word) {tags.insert(word)}
        }
        for case let list as [Any] in lists+[info["capabilities"]] {for value in list.prefix(64) {add(value)}}
        for (key,value) in info["capabilities"] as? Object ?? [:] {
            guard let enabled=Catalog.capabilityFlag(value) else{continue}
            if enabled {add(key)} else {disabled.insert(ModelRules.normalizeVariant(key.trimmingCharacters(in:.whitespacesAndNewlines).lowercased()))}
        }
        if Catalog.capabilityFlag(info["draft"])==false {disabled.insert("dflash2")}
        else if let draft=info["draft"] as? Object,
           draft["architecture"] as? String=="DFlash2DraftModel" || (draft["architectures"] as? [String])?.contains("DFlash2DraftModel")==true {
            tags.insert("dflash2")
        }
        if let spec=info["speculative_config"] as? Object,let method=(spec["method"] as? String)?.lowercased(),
           method.wholeMatch(of:#/dflash(?:[-_]?2)?|mtp|eagle[-_]?3/#) != nil {
            if Catalog.capabilityFlag(spec)==false {disabled.insert(method)} else {add(method)}
        }
        if let runner=(info["runner"] ?? (info["details"] as? Object)?["runner"]) as? String,runner.lowercased()=="mlx" {tags.insert("mlx")}
        if let number=(meta?["general.file_type"] ?? info["general.file_type"]) as? NSNumber,
           CFGetTypeID(number) != CFBooleanGetTypeID(),let index=Int(exactly:number),ModelRules.shared.ggufTypes.indices.contains(index),
           let label=ModelRules.shared.ggufTypes[index] {
            tags.insert("gguf")
            if notes.allSatisfy({$0=="DFlash2"}),Self.quantization(name)==nil {notes.insert(label,at:0)}
        }
        for (_,words) in ModelRules.variants where !disabled.isDisjoint(with:words) {tags.subtract(words)}
        tags.subtract(disabled)
        if replace || !tags.isEmpty || !disabled.isEmpty {detectedTags=tags.sorted()}
    }
    // Only read the denoiser's explicit quantization, never a text encoder or VAE's precision.
    mutating func detectImagePrecision(_ config:Object) {
        guard isImage,notes.isEmpty,Self.quantization(name)==nil else{return}
        var primary=Object()
        primary["quantization"]=config["quantization"]
        primary["quantization_config"]=config["quantization_config"]
        if let level=ModelRules.quantizationLabel(primary) {detectedTags=[level.lowercased()]}
    }
    mutating func readMetadata(_ info:Object,refreshingService:Bool=false) {
        let knownChat=backend == .compatible || backend == .external || backend == .studio || capabilities?.isEmpty==false
        if let values=Catalog.features(info,chatService:knownChat) {capabilities=values}
        if let levels=Catalog.reasoningLevels(info) {
            reasoningLevels=levels
            defaultReasoningLevel=Catalog.defaultReasoningLevel(info,levels:levels)
            if levels.isEmpty {capabilities?.removeAll{$0=="思考"}}
        }
        let details=info["details"] as? Object
        if backend == .ollama || backend == .external {
            if ((info["runner"] ?? details?["runner"]) as? String)?.lowercased()=="mlx" {modelFormat="MLX"}
        }
        let formats:[Any?]=[info["format"],info["model_format"],details?["format"],info["file_type"]]
        if modelFormat != "MLX",let format=formats.compactMap({($0 as? String)?.uppercased()}).first(where:ModelRules.containers.contains) {modelFormat=format}
        // A partial /api/show must not erase a verified manifest or a mixed layer map.
        let replace=refreshingService && manifestPath==nil
        let previous=notes
        if let level=ModelRules.metadataPrecision(info,allowConfig:replace || notes.allSatisfy({$0=="DFlash2"})) {
            notes=[level]+notes.filter{$0=="DFlash2"}
        }
        if replace {
            let changedPrecision=notes != previous && !previous.isEmpty && !notes.contains {layerPrecisions?.contains($0)==true}
            if changedPrecision {layerPrecisions=nil;detectedTags=nil}
        }
        detectTags(info)
    }
    var techniques:[String] {techniques(for:badges)}
    func techniques(for badges:[String])->[String] {
        if isImage {return badges.map{$0.uppercased()}}
        var labels=[backend.rawValue.uppercased()]
        if backend == .compatible,(apiEngine ?? engineLabel) == .splash {labels.insert("SPLASH",at:0)}
        if showsPort,let port=servicePort {labels.append("127.0.0.1:\(port)")}
        for label in badges.map({$0.uppercased()}) where !labels.contains(label) {labels.append(label)}
        return labels
    }
    var capabilityLabels:[String] {
        let aliases=ModelRules.aliases,order=ModelRules.shared.capabilityOrder
        var values=(capabilities ?? []).compactMap { value -> String? in
            if !isImage,ModelRules.variantWords.contains(ModelRules.normalizeVariant(value.lowercased())) {return nil}
            return aliases[value.uppercased().replacingOccurrences(of:"-",with:"_")] ?? value.uppercased()
        }
        if reasoningLevels?.isEmpty==true {values.removeAll{$0=="思考"}}
        if !isImage,reasoningLevels?.isEmpty==false {values.append("思考")}
        var labels=order.filter{values.contains($0)}
        for value in values where !labels.contains(value) {labels.append(value)}
        return labels
    }
    // A chat model can accept images and video without generating either.
    var outputIcon:String {outputIcon(for:capabilityLabels)}
    func outputIcon(for labels:[String])->String {
        if isVideo {return "video"}
        if isImage {return "image"}
        if labels.contains("文生视频") || labels.contains("图生视频") {return "video"}
        if labels.contains("文生图") || labels.contains("图生图") || labels.contains("图像编辑") {return "image"}
        if backend != .compatible || apiEngine != nil || engineLabel != nil ||
            labels.contains("补全") || labels.contains(where:ModelRules.shared.capabilityOrder.contains) {
            return "square-text"
        }
        return "box"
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
    let icon:String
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
        icon=model.outputIcon(for:capabilities)
        features=techniques.joined(separator:" · ")
        inputs=capabilities.isEmpty ? "能力未标明":capabilities.joined(separator:" · ")
        let names=[title,model.name,model.modelName ?? ""]
        let short=techniques.compactMap { full -> String? in
            let badge=LocalModel.compactBadge(full)
            return badge==full ? nil:badge
        }
        let widths=labels.compactMap(ModelRules.weightAlias).map(LocalModel.searchKey)
        tags=labels.map(LocalModel.searchKey)
        let formats=labels.compactMap(LocalModel.precisionSuffix).map(LocalModel.searchKey)
        keys=(names+techniques+short).map(LocalModel.searchKey)+widths+formats
        text=(names+[model.menuTitle]+techniques+capabilities).joined(separator:" ").lowercased()
    }

    static func results(_ rows:[Self],query:String,selectedID:String?)->[Self] {
        let q=query.isEmpty ? "":query.precomposedStringWithCompatibilityMapping.lowercased().replacing(#/\b([1-8](?:\.\d+)?)\s*bits?\b/#) { "\($0.1)bit" }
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
            if key.wholeMatch(of:#/[1-8](?:\.\d+)?bit/#) != nil {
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
