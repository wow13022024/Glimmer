import Foundation

// Engine IDs can be paths or endpoints. Leave them callable on the local API,
// but never copy them into another client's persistent model list.
private func privateAgentValue(_ value:String)->Bool {
    value.contains("://") || value.contains("\\") ||
        value.firstMatch(of:#/(?i)^(?:[a-z]:/|file:|https?:|data:|localhost:|/|~/|(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?:[:/]|$))|(?:^|/)\.\.(?:/|$)|:[^ ]*@/#) != nil
}
private func agentModelID(_ id:String,imageTool:Bool=false)->Bool {
    guard id.utf8.count<=256,!privateAgentValue(id),!["__proto__","prototype","constructor"].contains(id) else{return false}
    // Only structured image settings can carry folder tags such as (1) and [8bit].
    let checked=imageTool ? id.replacing(#/\([一-鿿A-Za-z0-9_.+ -]+\)|\[[一-鿿A-Za-z0-9_.+ -]+\]/#,with:"_"):id
    return checked.wholeMatch(of:#/(?:(?:hf\.co/)?[一-鿿A-Za-z0-9_][一-鿿A-Za-z0-9_.-]*/)?[一-鿿A-Za-z0-9_][一-鿿A-Za-z0-9_.:+@ -]*/#) != nil
}

// Chat entries are discovered dynamically. The optional image tool uses the unified ID.
// Discovery never imports arbitrary model metadata as OpenCode settings.
enum OpenCodeDiscovery {
    static let groupID="glimmer-mac",groupName="Glimmer · Mac"
    static let catalog="/v1/opencode/models",bootstrap="/v1/opencode.json"
    static func config(port:Int,models:[Object])->Object {
        var provider:Object=["name":groupName,"package":"@opencode/ai/providers/openai-compatible",
                             "settings":["baseURL":"http://127.0.0.1:\(port)/v1","apiKey":"glimmer"],
                             "discovery":["format":"openrouter","path":catalog]]
        // Keep one upstream ID for port matching. Named image tools pin the engine in the body.
        if let one=models.first(where:{$0["id"] as? String==LANAccess.alias}),
           (one["capabilities"] as? Object)?["image_generation"] as? Bool==true {
            var entries=Object()
            let reserved=Set(models.compactMap{$0["id"] as? String})
            var used=Set(models.compactMap { row -> String? in
                (row["output_modalities"] as? [String])?.contains("text")==true ? row["id"] as? String:nil
            })
            func add(_ row:Object,id:String?=nil) {
                let base=id ?? "Glimmer One Image"
                var key=base,n=1
                while used.contains(key) || (key != base && reserved.contains(key)) {
                    key=base+(n==1 ? " Image":" Image \(n)")
                    n+=1
                }
                used.insert(key)
                let edit=(row["capabilities"] as? Object)?["image_edit"] as? Bool==true
                var image:Object=["type":"image","modelID":LANAccess.alias,
                    "package":"@opencode/ai/providers/openai-compatible/images",
                    "settings":["apiKey":"glimmer"],
                    "capabilities":["tools":false,"input":edit ? ["text","image"]:["text"],"output":["image"]] as Object]
                if let id {image["body"]=["image_model":id]}
                entries[key]=image
            }
            add(one)
            for row in models {
                guard (row["capabilities"] as? Object)?["image_generation"] as? Bool==true,
                      (row["variants"] as? [Object])?.contains(where:{$0["selector"] as? String=="image_model"})==true,
                      let id=row["id"] as? String,agentModelID(id,imageTool:true)
                else{continue}
                add(row,id:id)
            }
            provider["models"]=entries
        }
        return ["$schema":"https://opencode.ai/config.json","providers":[groupID:provider]]
    }
    static func rows(_ items:[Object])->[Object] {
        items.compactMap { row in
            guard let id=row["id"] as? String,!privateAgentValue(id),(row["output_modalities"] as? [String])?.contains("text")==true,
                  let caps=row["capabilities"] as? Object else{return nil}
            // Reference images accepted by an edit pipeline cannot be used for chat.
            var inputs=(row["input_modalities"] as? [String] ?? ["text"]).filter{$0 != "image" || caps["chat_vision"] as? Bool==true}
            inputs.append("file")
            var params=[String]()
            if caps["tools"] as? Bool==true {params += ["tools","tool_choice"]}
            if caps["reasoning"] as? Bool==true {params.append("reasoning")}
            var result:Object=["id":id,"name":row["name"] as? String ?? id,"supported_parameters":params,
                               "architecture":["input_modalities":inputs,"output_modalities":["text"]]]
            if caps["reasoning"] as? Bool==true {
                // OpenRouter discovery otherwise invents a generic set of effort variants.
                result["reasoning"]=["supported_efforts":row["reasoning_levels"] as? [String] ?? []]
            }
            if let limit=row["context_length"] as? Int {result["context_length"]=limit}
            return result
        }
    }
}

struct ReasoningPolicy:Sendable {
    static let labels=["minimal":"极轻","low":"轻度","medium":"中等","high":"高等","xhigh":"极高","max":"极致"]
    static let budgetKeys=["reasoning_budget_tokens","thinking_token_budget","thinking_budget","thinking_budget_tokens"]
    var enabled=false
    var unsupported=false
    var levels=[String]()
    var choice="auto"
    var mlx=false

    static func budget(_ value:Any?)->Int? {Catalog.tokenLimit([value])}
    static func requested(_ body:Object,allowed:[String]?=nil)->String? {
        let options=body["reasoning"] as? Object,template=body["chat_template_kwargs"] as? Object
        return [body["reasoning_effort"],options?["effort"],body["think"],template?["reasoning_effort"]]
            .compactMap{($0 as? String)?.lowercased()}
            .first{labels[$0] != nil && allowed?.contains($0) != false}
    }
    static func accepts(_ level:String?,levels:[String])->Bool {
        guard let level,!levels.isEmpty else{return true}
        return levels.contains(level)
    }

    // Apply once the actual destination is known, including after a queued One switch.
    // Keep a valid positive client effort, never forward a contradictory opt-out.
    @discardableResult
    func apply(to body:inout Object,route:String,one:Bool=false)->String? {
        let native=route=="/api/chat" || route=="/api/generate"
        guard native || route=="/v1/chat/completions" || route=="/v1/responses" else{return nil}
        // Tools or media can force One onto a non-thinking engine. Missing metadata is inconclusive.
        if one && unsupported {
            for key in ["reasoning_effort","reasoning","thinking","think","enable_thinking"]+Self.budgetKeys {body[key]=nil}
            if var template=body["chat_template_kwargs"] as? Object {
                template["reasoning_effort"]=nil
                template["enable_thinking"]=nil
                body["chat_template_kwargs"]=template.isEmpty ? nil:template
            }
            return nil
        }
        guard enabled else{return nil}
        var options=body["reasoning"] as? Object ?? [:]
        var template=body["chat_template_kwargs"] as? Object ?? [:]
        let requested=Self.requested(body,allowed:levels.isEmpty ? nil:levels)
        let level=choice=="auto" ? nil:(requested ?? choice)
        for key in Self.budgetKeys {
            if body[key] != nil {body[key]=Self.budget(body[key])}
        }
        if var thinking=body["thinking"] as? Object {
            if thinking["budget_tokens"] != nil {thinking["budget_tokens"]=Self.budget(thinking["budget_tokens"])}
            if thinking["enabled"] != nil {thinking["enabled"]=true}
            if let type=thinking["type"] as? String,type != "adaptive" {thinking["type"]="enabled"}
            body["thinking"]=thinking
        }else if body["thinking"] != nil {body["thinking"]=true}
        if body["enable_thinking"] != nil {body["enable_thinking"]=true}
        if template["enable_thinking"] != nil {template["enable_thinking"]=true}
        if options["enabled"] != nil {options["enabled"]=true}
        if options["budget_tokens"] != nil {options["budget_tokens"]=Self.budget(options["budget_tokens"])}
        // Some engines give template kwargs precedence over top-level effort.
        if template["reasoning_effort"] != nil || mlx {template["reasoning_effort"]=level}
        if mlx {template["enable_thinking"]=true}
        body["reasoning_effort"]=nil
        options["effort"]=nil
        if native {
            if let level {body["think"]=level} else {body["think"]=true}
        }else{
            if body["think"] != nil {body["think"]=true}
            if let level {
                if route=="/v1/responses" {options["effort"]=level}
                else {body["reasoning_effort"]=level}
            }else{template["enable_thinking"]=true}
        }
        body["reasoning"]=options.isEmpty ? nil:options
        body["chat_template_kwargs"]=template.isEmpty ? nil:template
        // Never turn an injected default, a binary switch or a guessed level into a user preference.
        return levels.count>1 ? requested:nil
    }
}

// Image input may be vision, reference images for edits, or both. The two
// image flags distinguish generation from an edit-only pipeline.
func publishedModel(_ id:String,chat:[String]?,vision:Bool,images:[ImageOptions],
                    localName:String?=nil,maxContext:Int?=nil)->Object {
    let generate=images.contains{!$0.isVideo && !$0.requiresInput},edit=images.contains{!$0.isVideo && $0.referenceLimit>0}
    let video=images.contains{$0.isVideo}
    var input=vision || images.contains(where:{$0.referenceLimit>0}) ? ["text","image"]:["text"]
    if chat?.contains("音频")==true {input.append("audio")}
    if chat?.contains("视频")==true {input.append("video")}
    let output=(chat==nil ? []:["text"])+(generate || edit ? ["image"]:[])+(video ? ["video"]:[])
    let tools=chat?.contains("工具")==true
    let architecture=["input_modalities":input,"output_modalities":output]
    var capabilities:Object=["input":input,"output":output,"tools":tools,
                             "image_generation":generate,"image_edit":edit]
    if video {capabilities["video_generation"]=true}
    var row:Object=["id":id,"object":"model","created":0,"owned_by":"glimmer",
                    "input_modalities":input,"output_modalities":output,
                    "architecture":architecture,"supported_parameters":tools ? ["tools"]:[]]
    if let localName {
        row["name"]=localName
        // Reference images for edits do not imply a vision-capable chat model.
        capabilities["chat_vision"]=vision
        if chat != nil {capabilities["pdf_text"]=true}
        if chat?.contains("思考")==true {capabilities["reasoning"]=true}
        if let maxContext,maxContext>0,maxContext<=Int32.max {row["max_context"]=maxContext}
    }
    row["capabilities"]=capabilities
    return row
}

// Use the bound loopback address and public catalog, never Host or an engine URL.
func localAgentInfo(baseURL:String,models:[Object],routed:Bool)->Object {
    let one=models.first{$0["id"] as? String==LANAccess.alias}
    let summary=one ?? models.first
    let capabilities=summary?["capabilities"] as? Object
    var routes=[String:[String:String]]()
    func add(_ key:String,_ path:String,_ selector:String) {
        routes[key]=["path":path]
        if one != nil && routed {routes[key]?["selector"]=selector}
    }
    if (summary?["output_modalities"] as? [String])?.contains("text")==true {
        add("chat","/chat/completions","text_model")
    }
    if capabilities?["image_generation"] as? Bool==true {add("image_generation","/images/generations","image_model")}
    if capabilities?["image_edit"] as? Bool==true {add("image_edit","/images/edits","image_model")}
    if capabilities?["video_generation"] as? Bool==true {add("video_generation","/videos/generations","video_model")}
    var info:Object=["provider_id":"glimmer","provider_name":OpenCodeDiscovery.groupName,"platform":"macOS",
                     "protocol":"openai-compatible","base_url":baseURL,"authentication":"none",
                     "group_id":OpenCodeDiscovery.groupID,"group_by":"base_url","routes":routes,
                     "opencode":["config":OpenCodeDiscovery.bootstrap,"discovery":OpenCodeDiscovery.catalog]]
    if one != nil {info["unified_model"]=LANAccess.alias}
    return info
}

extension LocalModel {
    var effortKey:String {"reasoningEffort."+usageID}
    var intensityLevels:[String] {
        guard !isImage,let levels=reasoningLevels else{return []}
        return Catalog.reasoningOrder.filter{levels.contains($0) && ReasoningPolicy.labels[$0] != nil}
    }
    var effortOptions:[String] {
        let levels=intensityLevels
        return levels.count>1 ? levels:[]
    }
    // Older Strata Qwen4 endpoints support thinking but do not list named levels.
    private var legacyStrataThinking:Bool {
        !isImage && reasoningLevels==nil && (backend == .strata || apiEngine == .strata || apiOwner=="strata") &&
            name.lowercased().firstMatch(of:#/(?:^|[^a-z0-9])qwen[-_ ]?4(?:$|[^a-z0-9])/#) != nil
    }
    var routingCapabilities:[String] {
        let labels=capabilityLabels
        return legacyStrataThinking && !labels.contains("思考") ? labels+["思考"]:labels
    }
    var reasoningUnsupported:Bool {reasoningLevels?.isEmpty==true}
    func reasoningPolicy(_ preferences:UserDefaults)->ReasoningPolicy {
        guard !isImage else{return .init()}
        if reasoningUnsupported {return .init(unsupported:true)}
        let levels=intensityLevels
        if !levels.isEmpty {
            let defaults=[preferences.string(forKey:effortKey),defaultReasoningLevel,"high","medium"].compactMap{$0}
            let selected=defaults.first(where:levels.contains) ?? levels[levels.count-1]
            let engine=apiEngine ?? engineLabel
            return ReasoningPolicy(enabled:true,levels:levels,choice:selected,
                                   mlx:backend == .mlx || engine == .mlx || engine == .vlm)
        }
        if legacyStrataThinking {return ReasoningPolicy(enabled:true,choice:"high")}
        return ReasoningPolicy(enabled:reasoningLevels?.contains("on") ?? capabilityLabels.contains("思考"))
    }

    func preferredContext(_ preferences:UserDefaults)->Double {
        let options=contexts
        let saved=preferences.object(forKey:contextKey) as? Double ?? preferences.double(forKey:"ctx."+id)
        let prior=name=="qwen4:35b-a3b-dflash2-nvfp4" ? preferences.double(forKey:"context") : 0
        let preferred=saved>0 ? saved:prior
        return options.contains(preferred) ? preferred:options[options.count-1]
    }
}

// Only public model names cross the wire. Keep the exact catalog identity with
// each accepted request so a later picker change cannot retarget its usage.
struct LocalRouting {
    let revision=UUID()
    let current:LocalModel
    let choices:[LocalModel]
    let nativeChoices:[LocalModel]
    private let byName:[String:[Int]]
    private let imageModels:[LocalModel]
    private let ambiguous:[String:Set<String>]
    private let ambiguousNative:Set<String>
    private let recent:[String]
    var images=[String:ImageOptions]()
    let isReady:Bool
    private let lowMemory:()->Bool
    private let speed:(LocalModel)->Double?
    private let preferences:UserDefaults
    var contextLimit:(LocalModel)->Int?
    let prepare:@MainActor (LocalModel,Bool,Bool) async throws -> EngineRoute?
    let record:(UsageCount,LocalModel)->Void

    private static func modality(_ item:LocalModel)->String {item.isVideo ? "video":item.isImage ? "image":"text"}
    init(current:LocalModel,models:[LocalModel],preferences:UserDefaults,
         isReady:Bool=false,actualContext:Int?=nil,lowMemory:@escaping ()->Bool={false},
         speed:@escaping (LocalModel)->Double?={_ in nil},
         prepare:@escaping @MainActor (LocalModel,Bool,Bool) async throws -> EngineRoute?,
         record:@escaping (UsageCount,LocalModel)->Void) {
        self.current=current
        self.isReady=isReady
        self.lowMemory=lowMemory
        self.speed=speed
        self.preferences=preferences
        self.contextLimit={ model in
            if model.id==current.id,let actualContext,actualContext>0 {return actualContext}
            if model.backend == .mlx || model.backend == .compatible || model.backend == .basalt {
                return model.serviceContext ?? model.maxContext
            }
            return Int(model.preferredContext(preferences)*1024)
        }
        self.prepare=prepare
        self.record=record
        recent=preferences.stringArray(forKey:"recentEngines") ?? []
        // Each endpoint resolves names within its own output modality.
        let grouped=Dictionary(grouping:models,by:Self.modality).mapValues{Dictionary(grouping:$0,by:\.name)}
        ambiguous=grouped.mapValues{Set($0.compactMap{$0.value.count>1 ? $0.key:nil})}
        let accepted=[current]+models.filter {item in
            !item.name.isEmpty && item.name != LANAccess.alias &&
                (item.name != current.name || Self.modality(item) != Self.modality(current)) &&
                grouped[Self.modality(item)]?[item.name]?.count==1
        }
        choices=accepted
        byName=Dictionary(grouping:accepted.indices,by:{accepted[$0].name})
        // Resolve names within the protocol: GGUF and MLX cannot serve /api/ requests.
        let native=models.filter(Self.ollama)
        let conflicts=Set(Dictionary(grouping:native,by:\.name).compactMap{$0.value.count>1 ? $0.key:nil})
        ambiguousNative=conflicts
        let selected=Self.ollama(current)
        nativeChoices=(selected ? [current]:[])+native.filter {
            !$0.name.isEmpty && $0.name != LANAccess.alias && (!selected || $0.name != current.name) && !conflicts.contains($0.name)
        }
        imageModels=(current.isImage ? [current]:[])+models.filter {
            $0.isImage && !$0.name.isEmpty && $0.id != current.id && $0.name != LANAccess.alias
        }
        for model in choices where model.isImage {
            images[model.id]=ImageOptions(model,preferences:preferences)
        }
    }

    static func ollama(_ model:LocalModel)->Bool {model.backend == .ollama || model.backend == .external}
    private func named(_ id:String)->[LocalModel] {
        (byName[id] ?? []).map{choices[$0]}
    }
    // Both local discovery and authenticated One discovery need a limit that
    // every possible chat destination can honor. Unknown is not unlimited.
    func contextLength(for items:[LocalModel])->Int? {
        var minimum:Int?
        for item in items where !item.isImage {
            guard let value=contextLimit(item),value>0,value<=Int32.max else{return nil}
            let maximum=item.maxContext.flatMap{$0>0 ? $0:nil} ?? value
            minimum=min(minimum ?? value,value,maximum)
        }
        return minimum
    }
    func listing(_ ids:[String],local:Bool=false)->[Object] {
        // The same immutable index serves discovery, details and exact requests.
        return ids.compactMap {id in
            let items=id==LANAccess.alias ? choices:named(id)
            guard !items.isEmpty else{return nil}
            // One may draw tools, reasoning and vision from different chat models.
            let text=items.first{!$0.isImage}
            var chat=Set<String>(),thinkers=[LocalModel]()
            for item in items where !item.isImage {
                let caps=item.routingCapabilities
                chat.formUnion(caps)
                if caps.contains("思考") {thinkers.append(item)}
            }
            var row=publishedModel(id,chat:text==nil ? nil:Array(chat),vision:chat.contains("视觉"),images:items.compactMap{images[$0.id]},
                                   localName:local ? id:nil,maxContext:id==LANAccess.alias ? nil:text?.maxContext)
            // A unified ID must keep the same scale when tools or media change its destination.
            if let first=thinkers.first {
                let levels=first.intensityLevels.filter {level in thinkers.allSatisfy{$0.reasoningLevels?.contains(level)==true}}
                if !levels.isEmpty {
                    row["reasoning_levels"]=levels
                    if local {
                        let choice=first.reasoningPolicy(preferences).choice
                        // Without a selected thinker, One can only report a unanimous choice.
                        if levels.contains(choice),id != LANAccess.alias || first.id==current.id ||
                            thinkers.dropFirst().allSatisfy({$0.reasoningPolicy(preferences).choice==choice}) {
                            row["reasoning_effort"]=choice
                        }
                    }
                }
            }
            if local {row["context_length"]=contextLength(for:items)}
            if local,id != LANAccess.alias {
                if privateAgentValue(id) {row["agent_eligible"]=false}
                for model in items where model.isImage {
                    guard let options=images[model.id] else{continue}
                    if options.isVideo {
                        row["video_parameters"]=["size":options.defaultSize,"seconds":options.seconds,
                            "sizes":options.availableVideoSizes,"max_reference_images":options.referenceLimit] as Object
                    }else{
                        row["image_parameters"]=["size":options.defaultSize,"steps":options.steps,
                            "supports_strength":options.strength,"max_reference_images":options.referenceLimit] as Object
                    }
                }
                // A name can be shared across output types. Publish only routable
                // entries and keep the actual file, API host and credentials local.
                let variants:[Object]=items.map { item in
                    let output=Self.modality(item),labels=item.badges,title=item.displayTitle(labels)
                    let name=title.isEmpty || privateAgentValue(title) || item.modelName.map(privateAgentValue)==true ? id:title
                    var entry:Object=["name":name,"output":output,"features":item.agentFeatures(labels)]
                    if ambiguous[output]?.contains(id)==true {entry["requires_selection"]=true}
                    else {entry["selector"]=output+"_model"}
                    return entry
                }
                // The selected engine comes first internally. Publish a stable name across switches.
                let ordered=["text","image","video"].compactMap { output in variants.first{$0["output"] as? String==output} }
                row["name"]=ordered.first?["name"]
                row["variants"]=ordered
            }
            return row
        }
    }

    private static let agentSetup:String? = {
        let file=Bundle.main.bundleURL.pathExtension=="app" ? Bundle.main.url(forResource:"AgentHelper",withExtension:"txt")
            : URL(fileURLWithPath:"Resources/AgentHelper.txt")
        guard let file else{return nil}
        return try? String(contentsOf:file,encoding:.utf8).trimmingCharacters(in:.whitespacesAndNewlines)
    }()

    // The live catalog is authoritative. Keep private engine metadata and paths off the clipboard.
    func agentConnectionText(port:Int)->String? {
        guard OpenCodeEndpoint.valid(port) else{return nil}
        let base="http://127.0.0.1:\(port)/v1",one=LANAccess.alias
        let info=localAgentInfo(baseURL:base,models:listing([one]),routed:true)
        guard let routes=info["routes"] as? [String:[String:String]],!routes.isEmpty else{return nil}
        guard let setup=Self.agentSetup,!setup.isEmpty else{return nil}
        var lines=[setup,"",
            "分组  \(OpenCodeDiscovery.groupName)（\(OpenCodeDiscovery.groupID)）",
            "本机 API  \(base)（OpenAI 兼容）",
            "认证  无需密钥，客户端必填时使用 glimmer",
            "统一模型 ID  \(one)",
            "实时模型清单  GET \(base)/models"
        ]
        for (key,label) in [("chat","对话"),("image_generation","生图"),("image_edit","编辑图片"),("video_generation","生成视频")] {
            if let path=routes[key]?["path"] {lines.append("\(label)  POST \(base)\(path)")}
        }
        if routes["chat"] != nil {
            lines.append("Codex  POST \(base)/responses（仅在引擎支持 Responses 时使用独立提供商和配置，不替换登录账号）")
        }
        if routes["chat"] != nil || routes["image_generation"] != nil {
            lines.append("OpenCode 分组配置  GET http://127.0.0.1:\(port)\(OpenCodeDiscovery.bootstrap)（支持时合并 providers，保留 discovery 和图片条目）")
        }
        var ids=[String:[String]](),budget=2048
        for item in choices where item.name != one {
            let id=item.name
            budget-=id.utf8.count+3
            // Omit the snapshot rather than present a partial list or paste untrusted free text.
            guard budget>=0,agentModelID(id)
            else{ids.removeAll();break}
            ids[Self.modality(item),default:[]].append(id)
        }
        if !ids.isEmpty,let data=try? JSONSerialization.data(withJSONObject:ids,options:[.sortedKeys,.withoutEscapingSlashes]),data.count<=2048 {
            lines.append("各输出类型的模型 ID  "+String(decoding:data,as:UTF8.self))
        }else{lines.append("模型 ID 清单已省略，请读取实时模型清单。")}
        return lines.joined(separator:"\n")
    }

    private static func toolOutput(_ type:String?)->Bool {
        type=="function_call_output" || type=="custom_tool_call_output"
    }

    private static func containsObject(_ value:Any?,matching test:(Object)->Bool={_ in true})->Bool {
        (value as? [Any])?.contains { item in
            guard let fields=item as? Object else{return false}
            return test(fields)
        }==true
    }

    private static let inputLabels:Set<String>=["文本","视觉","音频","视频"]

    private static func nonempty(_ value:Any?)->Bool {
        (value as? String)?.contains(where:{!$0.isWhitespace})==true
    }
    // An inline media header alone must not trigger a model switch.
    private static func mediaValue(_ value:Any?)->Bool {
        guard let text=value as? String else{return false}
        guard text.prefix(5).lowercased()=="data:" else{return nonempty(text)}
        guard let comma=text.firstIndex(of:",") else{return false}
        return text[text.index(after:comma)...].contains(where:{!$0.isWhitespace})
    }
    private static func references(_ item:Object)->Bool {
        guard let images=item["images"] as? [Any] else{return false}
        return !images.isEmpty && images.allSatisfy(mediaValue)
    }
    // Routing and wake checks must agree on what constitutes a media input.
    private static func mediaInput(_ item:Object)->String? {
        func url(_ value:Any?)->Bool {mediaValue((value as? Object)?["url"] ?? value) || nonempty(item["file_id"])}
        switch item["type"] as? String {
        case "image_url","input_image":return url(item["image_url"]) ? "视觉":nil
        case "audio_url","input_audio":
            return mediaValue((item["input_audio"] as? Object)?["data"]) || url(item["audio_url"]) ? "音频":nil
        case "video_url","input_video":return url(item["video_url"]) ? "视频":nil
        case "file","input_file":
            // Only inspect the inline MIME header, never guess from a filename or fetch a URL.
            let file=item["file"] as? Object ?? item
            guard let data=firstValue(file["file_data"],file["file_url"]) as? String else{return nil}
            let header=String(decoding:data.utf8.prefix(256),as:UTF8.self)
            guard let kind=header.prefixMatch(of:#/(?i)data:(image|audio|video)\/[a-z0-9_.+-]+(?:;[^,]*)?,\S/#)?.1 else{return nil}
            return ["image":"视觉","audio":"音频","video":"视频"][kind.lowercased()]
        default:return nil
        }
    }

    static func chatInputs(_ body:Object,route:String)->Set<String> {
        if route=="/api/generate" {return references(body) ? ["视觉"]:[]}
        if route=="/api/chat" {return containsObject(body["messages"],matching:references) ? ["视觉"]:[]}
        let responses=route=="/v1/responses"
        guard responses || route=="/v1/chat/completions" else{return []}
        var required=Set<String>()
        func inspect(_ item:Object) {
            if let label=mediaInput(item) {required.insert(label)}
        }
        if responses,let prompt=body["prompt"] as? Object,nonempty(prompt["id"]),let variables=prompt["variables"] as? Object {
            for case let item as Object in variables.values {inspect(item)}
        }
        for case let item as Object in body[responses ? "input":"messages"] as? [Any] ?? [] {
            inspect(item)
            for case let part as Object in item["content"] as? [Any] ?? [] {inspect(part)}
            if responses && toolOutput(item["type"] as? String) {
                for case let part as Object in item["output"] as? [Any] ?? [] {inspect(part)}
            }
        }
        return required
    }

    // A blank text part is common alongside an image, but cannot wake a model by itself.
    private static func contentInput(_ value:Any?,allowBlankText:Bool=false)->Bool {
        guard let parts=value as? [Object] else{return allowBlankText ? value is String:nonempty(value)}
        var present=allowBlankText && !parts.isEmpty
        for part in parts {
            switch part["type"] as? String {
            case "text","input_text","output_text":
                guard let text=part["text"] as? String else{return false}
                present=present || nonempty(text)
            case "file","input_file":
                let file=part["file"] as? Object ?? part
                guard nonempty(file["file_id"]) || mediaValue(file["file_data"]) || mediaValue(file["file_url"]) else{return false}
                present=true
            case "refusal" where nonempty(part["refusal"]):present=true
            default:
                guard mediaInput(part) != nil else{return false}
                present=true
            }
        }
        return present
    }

    private static func ollamaInput(_ value:Any?,_ item:Object)->Bool {
        guard let images=item["images"],!(images is NSNull),(images as? [Any])?.isEmpty != true else{return nonempty(value)}
        return (value==nil || value is NSNull || value is String) && references(item)
    }

    // Some clients prepend optional empty instructions. Always validate the last message and media.
    private static func messageInput(_ message:Object,hasNext:Bool,native:Bool=false)->Bool {
        let role=message["role"] as? String,images=message["images"],value=message["content"]
        let optional=hasNext && (role=="system" || role=="developer") &&
            (images==nil || images is NSNull || (images as? [Any])?.isEmpty==true)
        if native {return optional ? value is String:ollamaInput(value,message)}
        return contentInput(value,allowBlankText:optional)
    }

    private static func chatHistoryInput(_ value:Any?,native:Bool)->Bool {
        guard let messages=value as? [Object],!messages.isEmpty else{return false}
        var calls=Set<String>(),unresolved=Set<String>()
        // Native Ollama may omit IDs. Each call in this tool batch permits one named result.
        var nativeCalls=[String:Int]()
        for (index,message) in messages.enumerated() {
            guard let role=message["role"] as? String,nonempty(role) else{return false}
            if native,role != "tool" {nativeCalls.removeAll()}
            if role=="assistant",nonempty((message["function_call"] as? Object)?["name"]) {continue}
            let value=message["content"]
            let content=messageInput(message,hasNext:index+1<messages.count,native:native)
            if role=="assistant",let tools=message["tool_calls"] as? [Object],!tools.isEmpty {
                for tool in tools {
                    let name=(tool["function"] as? Object)?["name"] as? String
                    let named=nonempty(name) || nonempty((tool["custom"] as? Object)?["name"])
                    guard let id=tool["id"] as? String,nonempty(id) else {
                        if !named {return false}
                        if native,tool["id"]==nil || tool["id"] is NSNull,let name,nonempty(name) {nativeCalls[name,default:0]+=1}
                        continue
                    }
                    calls.insert(id)
                    // An ID-only replay is meaningful only when the history contains its result.
                    if !named && !content {unresolved.insert(id)}
                }
                continue
            }
            if role=="tool",let id=message["tool_call_id"] as? String,calls.remove(id) != nil {
                unresolved.remove(id)
                if value is String {continue} // A matched result may be empty.
            }
            if native,role=="tool",message["tool_call_id"]==nil || message["tool_call_id"] is NSNull,
               let name=message["tool_name"] as? String,let count=nativeCalls[name],count>0 {
                nativeCalls[name]=count-1
                let images=message["images"]
                if value is String,images==nil || images is NSNull || (images as? [Any])?.isEmpty==true {continue}
            }
            // A refusal can replace assistant text in history, never the new request.
            if !native,role=="assistant",index+1<messages.count,nonempty(message["refusal"]),
               value==nil || value is NSNull || value is String,message["images"]==nil || message["images"] is NSNull {continue}
            if !content {return false}
        }
        return unresolved.isEmpty
    }

    static func canActivate(_ body:Object,route:String)->Bool {
        guard nonempty(body["model"]) else{return false}
        if let stream=body["stream"],!(stream is NSNull),CFGetTypeID(stream as CFTypeRef) != CFBooleanGetTypeID() {return false}
        switch route {
        case "/api/generate":return ollamaInput(body["prompt"],body)
        case "/v1/completions":
            func tokens(_ value:Any?)->Bool {
                guard let values=value as? [Any],!values.isEmpty else{return false}
                return values.allSatisfy {
                    guard let n=$0 as? NSNumber,CFGetTypeID(n) != CFBooleanGetTypeID(),let token=Int(exactly:n) else{return false}
                    return (0...9_007_199_254_740_991).contains(token)
                }
            }
            if nonempty(body["prompt"]) {return true}
            guard let prompts=body["prompt"] as? [Any],!prompts.isEmpty else{return false}
            return prompts.allSatisfy(nonempty) || tokens(prompts) || prompts.allSatisfy(tokens)
        case "/v1/responses":
            if nonempty((body["prompt"] as? Object)?["id"]) || nonempty(body["input"]) {return true}
            guard let input=body["input"] as? [Object],!input.isEmpty else{return false}
            var calls=Set<String>()
            return input.enumerated().allSatisfy { index,item in
                let type=item["type"] as? String
                if toolOutput(type) {
                    guard let id=item["call_id"] as? String,nonempty(id) else{return false}
                    let matched=calls.remove(id) != nil || nonempty(body["previous_response_id"])
                    return contentInput(item["output"]) || (matched && item["output"] is String)
                }
                switch type {
                case "function_call","custom_tool_call":
                    if let id=item["call_id"] as? String,nonempty(id) {calls.insert(id)}
                    return nonempty(item["name"])
                case "item_reference","reasoning":return nonempty(item["id"]) || nonempty(item["encrypted_content"])
                case "message",nil:return messageInput(item,hasNext:index+1<input.count)
                default:return contentInput([item])
                }
            }
        case "/v1/chat/completions","/api/chat":
            return chatHistoryInput(body["messages"],native:route=="/api/chat")
        default:return false
        }
    }

    private static func firstValue(_ values:Any?...)->Any? {
        values.lazy.compactMap{$0}.first{!($0 is NSNull)}
    }

    private static func usesTools(_ body:Object)->Bool {
        let choice=firstValue(body["tool_choice"],body["function_call"])
        if choice as? String=="none" {return false}
        if choice as? String=="required" || containsObject(body["tools"]) || containsObject(body["functions"]) {return true}
        // Agents can repeat a named tool choice without its declaration list.
        if let fields=choice as? Object,
           firstValue(body["tool_choice"])==nil || fields["type"] as? String=="function" || fields["type"] as? String=="custom",
           let name=firstValue((fields["function"] as? Object)?["name"],fields["name"]) as? String,
           !name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty {return true}
        // A follow-up may only supply tool results, without repeating the declarations.
        return containsObject(firstValue(body["messages"],body["input"])) { message in
            let role=message["role"] as? String,type=message["type"] as? String
            if role=="tool" || role=="function" || toolOutput(type) || type=="function_call" || type=="custom_tool_call" {return true}
            return role=="assistant" && (containsObject(message["tool_calls"]) ||
                ((message["function_call"] as? Object)?["name"] as? String)?.isEmpty==false)
        }
    }

    struct ReasoningRequest {
        var enabled=false
        var effort:String?
        var budget=0
        var budgetFields=Object()
    }
    static func reasoningRequest(_ body:Object)->ReasoningRequest {
        var intent=ReasoningRequest(effort:ReasoningPolicy.requested(body))
        // Budget aliases describe the same allowance. Rebuild only these numeric fields for LAN requests.
        for key in ReasoningPolicy.budgetKeys {
            guard let value=ReasoningPolicy.budget(body[key]) else{continue}
            intent.budgetFields[key]=value
            intent.budget=max(intent.budget,value)
        }
        for key in ["thinking","reasoning"] {
            guard let value=ReasoningPolicy.budget((body[key] as? Object)?["budget_tokens"]) else{continue}
            intent.budgetFields[key]=["budget_tokens":value]
            intent.budget=max(intent.budget,value)
        }
        intent.enabled=intent.effort != nil || usesReasoning(body,budget:intent.budget)
        return intent
    }
    private static func usesReasoning(_ body:Object,budget:Int)->Bool {
        let reasoning=body["reasoning"] as? Object,template=body["chat_template_kwargs"] as? Object
        let thinking=body["thinking"] as? Object
        let effort=firstValue(body["reasoning_effort"],reasoning?["effort"],body["think"],
                              body["enable_thinking"],template?["enable_thinking"],template?["reasoning_effort"])
        if let level=effort as? String {return ReasoningPolicy.labels[level.lowercased()] != nil}
        if effort==nil,let type=thinking?["type"] as? String {
            return type=="enabled" || type=="adaptive"
        }
        let enabled=thinking==nil ? body["thinking"]:thinking?["enabled"]
        if let value=effort ?? firstValue(enabled,reasoning?["enabled"]) {
            guard let flag=value as? NSNumber else{return false}
            return CFGetTypeID(flag)==CFBooleanGetTypeID() && flag.boolValue
        }
        return budget>0
    }

    private struct ContextDemand {
        let basic:Int,full:Int,continuation:Bool
        func needed(for item:LocalModel)->Int {item.reasoningUnsupported ? basic:full}
    }
    // Estimate only the text budget. Inline media is not text and a completion
    // batch needs room for its longest prompt, not the sum of all prompts.
    private static func contextDemand(_ body:Object,route:String,budget:Int)->ContextDemand {
        func bytes(_ value:Any?)->Int {(value as? String)?.utf8.count ?? 0}
        func text(_ value:Any?)->Int {
            guard let parts=value as? [Object] else{return bytes(value)}
            return parts.reduce(0){$0+bytes($1["text"])+bytes($1["refusal"])}
        }
        func schema(_ value:Any?)->Int {
            guard let value,value is [Any] || value is Object else{return 0}
            return (try? JSONSerialization.data(withJSONObject:value,options:.withoutEscapingSlashes))?.count ?? 0
        }
        let native=route.hasPrefix("/api/")
        var input=bytes(body["system"])+bytes(body["instructions"])+schema(body["tools"])+schema(body["functions"])
        input+=schema(body["response_format"])+schema((body["text"] as? Object)?["format"])
        // Count an inline Ollama schema, not its plain "json" flag.
        if native {input+=schema(body["format"])}
        if route=="/api/generate" {input+=bytes(body["template"])}
        var continuation=route=="/v1/responses" && nonempty(body["previous_response_id"])
        if route=="/api/generate" || route=="/v1/completions" {
            var longest=bytes(body["prompt"])
            if let batch=body["prompt"] as? [Any] {
                if batch.first is NSNumber {longest=batch.count*3}
                else {
                    for prompt in batch {
                        longest=max(longest,((prompt as? [Any])?.count ?? 0)*3,bytes(prompt))
                    }
                }
            }
            input+=longest+bytes(body["suffix"])
            if route=="/api/generate",let tokens=body["context"] as? [Any],!tokens.isEmpty {
                input+=tokens.count*3
                continuation=true
            }
        }else {
            if route=="/v1/responses",let prompt=body["prompt"] as? Object,nonempty(prompt["id"]),
               let variables=prompt["variables"] as? Object {
                for v in variables.values {input+=text(v)+bytes((v as? Object)?["text"])}
            }
            let messages=body[route=="/v1/responses" ? "input":"messages"]
            input+=bytes(messages)
            for m in messages as? [Object] ?? [] {
                input+=12+text(m["content"])+text(m["output"])+bytes(m["text"])+bytes(m["arguments"])
                input+=text(m["input"])+bytes(m["refusal"])+schema(m["tool_calls"])+schema(m["function_call"])
                if m["role"] as? String=="assistant" {
                    input+=bytes(m["reasoning_content"])+bytes(m["thinking"])+text(m["reasoning"])
                }
                if route=="/v1/responses",m["type"] as? String=="reasoning" {input+=text(m["summary"])}
                if ["assistant","tool","function"].contains(m["role"] as? String ?? "") || toolOutput(m["type"] as? String) {continuation=true}
            }
        }
        let options=native ? body["options"] as? Object:nil
        let output=native ? options?["num_predict"]:firstValue(body["max_completion_tokens"],body["max_output_tokens"],body["max_tokens"])
        let requested=Catalog.tokenLimit([options?["num_ctx"]]) ?? 0
        // A total output cap includes thinking. Only reserve a separate budget if it will reach the engine.
        let tokens=(input+2)/3,cap=Catalog.tokenLimit([output])
        return ContextDemand(basic:max(requested,tokens+(cap ?? 0)),full:max(requested,tokens+(cap ?? budget)),continuation:continuation)
    }

    private func preferred(_ matches:[LocalModel])throws->LocalModel {
        guard let first=matches.first else{throw Rejection.route}
        if first.id==current.id {return first}
        for key in recent {
            if let item=matches.first(where:{$0.id==key}) {return item}
        }
        return first
    }

    private func pinned(_ item:LocalModel,effort:String?)throws->LocalModel {
        if let effort,!ReasoningPolicy.accepts(effort,levels:item.intensityLevels) {throw Rejection.effort}
        return item
    }
    private func reasoningCandidates(_ items:[LocalModel],_ reason:ReasoningRequest)throws->[LocalModel] {
        guard reason.enabled else{return items}
        let capable=items.filter{$0.routingCapabilities.contains("思考")}
        if let effort=reason.effort {
            let exact=capable.filter{$0.reasoningLevels?.contains(effort)==true}
            if !exact.isEmpty {return exact}
            if capable.contains(where:{!$0.intensityLevels.isEmpty}) {throw Rejection.effort}
        }
        return capable.isEmpty ? items:capable
    }

    private func adaptiveChoice(_ models:[LocalModel],demand:ContextDemand?,low:Bool,reason:ReasoningRequest,excluding failedID:String?)throws->LocalModel {
        var candidates=models
        if let demand {
            var fit=[LocalModel](),possible=[LocalModel](),knownLongFit=false
            for model in models {
                let needed=demand.needed(for:model)
                if let limit=contextLimit(model),limit>0 {
                    guard limit>=needed else{continue}
                    if needed>8192 {knownLongFit=true}
                    fit.append(model)
                }else if needed<=8192 {fit.append(model)}
                possible.append(model)
            }
            if knownLongFit {candidates=fit}
            else if !possible.isEmpty {candidates=possible}
            else {
                guard failedID==nil else{throw Rejection.route}
                return try pinned(preferred(models),effort:reason.effort)
            }
        }
        candidates=try reasoningCandidates(candidates,reason)
        if let failedID {candidates.removeAll{$0.id==failedID}}
        let first=try preferred(candidates)
        if candidates.count<2 || demand?.continuation==true {return first}
        if low {
            // On-disk weights are a relative hint, never a RAM requirement.
            let light=candidates.reduce(first){$1.size>0 && $1.size<$0.size ? $1:$0}
            return Double(light.size)<=Double(first.size)*0.75 ? light:first
        }
        if isReady && first.id==current.id {return first}
        guard let baseline=speed(first),baseline>0 else{return first}
        var best=first,rate=baseline
        for model in candidates where model.id != first.id {
            if let value=speed(model),value>rate {best=model;rate=value}
        }
        return rate>=baseline*1.3 ? best:first
    }

    func queuedModel(_ item:LocalModel,route:String)throws->LocalModel {
        let candidates=route.hasPrefix("/api/") ? nativeChoices:named(item.name)
        guard let fresh=candidates.first(where:{$0.id==item.id}),
              fresh.matchesSource(of:item),fresh.usageID==item.usageID else{throw Rejection.unavailable}
        return fresh
    }

    func target(_ id:String?,route:String,body:Object,excluding failedID:String?=nil,owner:((LocalModel)->Bool)?=nil,
                queued:LocalModel?=nil)throws->LocalModel {
        if failedID != nil && (id != LANAccess.alias || body["text_model"] != nil || body["image_model"] != nil || body["video_model"] != nil) {
            throw Rejection.route
        }
        let image=ImageOptions.isMedia(route),video=route==ImageOptions.video
        guard body[video ? "image_model":"video_model"]==nil else{throw Rejection.bad}
        if let requested=body["text_model"] {
            guard route=="/v1/chat/completions",id==LANAccess.alias,body["image_model"]==nil,
                  let name=requested as? String,name != LANAccess.alias,!name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
            else{throw Rejection.bad}
            guard ambiguous["text"]?.contains(name) != true,let item=named(name).first(where:{!$0.isImage})
            else{throw Rejection.route}
            let inputs=Self.chatInputs(body,route:route)
            if !inputs.isEmpty {
                let caps=item.capabilityLabels
                guard inputs.isSubset(of:caps) || Self.inputLabels.isDisjoint(with:caps) else{throw Rejection.route}
            }
            return try pinned(item,effort:ReasoningPolicy.requested(body))
        }
        if let requested=body[video ? "video_model":"image_model"] {
            guard image,let name=requested as? String,name != LANAccess.alias,
                  !name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty else{throw Rejection.bad}
            let item=try namedImage(name,video:video,unique:true)
            if let id,id != LANAccess.alias,try namedImage(id,video:video).id != item.id {throw Rejection.bad}
            guard images[item.id]?.supports(body,route:route)==true else{throw Rejection.bad}
            return item
        }
        let native=route.hasPrefix("/api/")
        let candidates=native ? nativeChoices:choices
        if id==LANAccess.alias || (image && id==nil) {
            func accepts(_ item:LocalModel)->Bool {
                if image {return images[item.id]?.supports(body,route:route)==true}
                return !item.isImage && (!native || Self.ollama(item))
            }
            let inputs=image ? Set<String>():Self.chatInputs(body,route:route)
            let reason=image ? ReasoningRequest():Self.reasoningRequest(body)
            let tools = !image && Self.usesTools(body)
            let adaptive=id==LANAccess.alias && (image || Self.canActivate(body,route:route))
            if !adaptive,failedID != nil {throw Rejection.route}
            let demand=adaptive && !image ? Self.contextDemand(body,route:route,budget:reason.budget):nil
            // Native references and token IDs are meaningful only to the original engine.
            if owner != nil || (route=="/v1/responses" && Self.nonempty(body["previous_response_id"])) ||
                (route=="/api/generate" && (body["context"] as? [Any])?.isEmpty==false) {
                guard failedID==nil else{throw Rejection.route}
                let choices=candidates.filter(accepts)
                let original=try preferred(owner.map{choices.filter($0)} ?? choices)
                let caps=original.capabilityLabels
                guard inputs.isSubset(of:caps) || Self.inputLabels.isDisjoint(with:caps) else{throw Rejection.route}
                if let demand,let limit=contextLimit(original),limit>0,demand.needed(for:original)>limit {throw Rejection.route}
                return try pinned(original,effort:reason.effort)
            }
            let low=adaptive && lowMemory()
            // Keep the admitted target while it still fits, even if another request just switched engines.
            let preferredItem=queued ?? current
            if failedID==nil,accepts(preferredItem) {
                let caps=preferredItem.routingCapabilities
                if inputs.isSubset(of:caps) && (!tools || caps.contains("工具")) &&
                    (!reason.enabled || caps.contains("思考")) && (reason.effort.map{preferredItem.reasoningLevels?.contains($0)==true} ?? true) {
                    if !adaptive {return preferredItem}
                    let fits=demand.map{$0.needed(for:preferredItem) <= (contextLimit(preferredItem) ?? 8192)} ?? true
                    if fits && (queued != nil || demand?.continuation==true || (isReady && !low)) {return preferredItem}
                }
            }
            var matches=candidates.filter(accepts)
            if !inputs.isEmpty {
                // A service without input declarations is a last resort. Partial support is insufficient.
                let known=matches.filter{inputs.isSubset(of:$0.capabilityLabels)}
                matches=known.isEmpty ? matches.filter{Self.inputLabels.isDisjoint(with:$0.capabilityLabels)}:known
            }
            if tools {
                let capable=matches.filter{$0.capabilityLabels.contains("工具")}
                if !capable.isEmpty {matches=capable}
            }
            if adaptive {
                return try adaptiveChoice(matches,demand:demand,low:low,reason:reason,excluding:failedID)
            }
            return try preferred(reasoningCandidates(matches,reason))
        }
        guard let id else{return current}
        guard !id.isEmpty else{throw Rejection.route}
        if image {return try namedImage(id,video:video)}
        if let exact=(native ? nativeChoices:named(id)).first(where:{$0.name==id && !$0.isImage}) {return exact}
        // A duplicate exact ID needs a manual selection, not a different Ollama model.
        guard !(native ? ambiguousNative.contains(id):ambiguous["text"]?.contains(id)==true),
              let alternate=ollamaAlternate(id),let match=candidates.first(where:{Self.ollama($0) && $0.name==alternate})
        else{throw Rejection.route}
        return match
    }

    private func namedImage(_ id:String,video:Bool,unique:Bool=false)throws->LocalModel {
        guard id.utf8.count<=1024,!id.hasPrefix("/"),!id.contains("|") else{throw Rejection.route}
        let item:LocalModel
        if let exact=named(id).first(where:{$0.isImage && $0.isVideo==video}) {
            item=exact
        }else {
            let key=LocalModel.imageKey(id)
            guard !key.isEmpty else{throw Rejection.route}
            let matches=imageModels.filter{$0.isVideo==video && $0.matchesImageKey(key)}
            guard matches.count==1,images[matches[0].id] != nil else{throw Rejection.route}
            item=matches[0]
        }
        // A distinct display alias must not bypass a duplicate public model ID.
        guard !unique || ambiguous[Self.modality(item)]?.contains(item.name) != true else{throw Rejection.route}
        return item
    }
}
