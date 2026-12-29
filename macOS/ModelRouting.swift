import Foundation

// Image input may be vision, reference images for edits, or both. The two
// image flags distinguish generation from an edit-only pipeline.
func publishedModel(_ id:String,chat:[String]?,vision:Bool,images:[ImageOptions],
                    localName:String?=nil,maxContext:Int?=nil)->Object {
    let generate=images.contains{!$0.isVideo && !$0.requiresInput},edit=images.contains{!$0.isVideo && $0.referenceLimit>0}
    let video=images.contains{$0.isVideo}
    var input=vision || images.contains(where:{$0.referenceLimit>0}) ? ["text","image"]:["text"]
    if localName != nil {
        if chat?.contains("音频")==true {input.append("audio")}
        if chat?.contains("视频")==true {input.append("video")}
    }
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
    var info:Object=["provider_id":"glimmer","provider_name":"Glimmer · Mac","platform":"macOS",
                     "protocol":"openai-compatible","base_url":baseURL,"authentication":"none",
                     "group_by":"base_url","routes":routes]
    if one != nil {info["unified_model"]=LANAccess.alias}
    return info
}

extension LocalModel {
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
    func listing(_ ids:[String],local:Bool=false)->[Object] {
        // The same immutable index serves discovery, details and exact requests.
        return ids.compactMap {id in
            let items=id==LANAccess.alias ? choices:named(id)
            guard !items.isEmpty else{return nil}
            // One may draw tools, reasoning and vision from different chat models.
            let text=items.first{!$0.isImage}
            var chat=Set<String>()
            for item in items where !item.isImage {chat.formUnion(item.capabilityLabels)}
            var row=publishedModel(id,chat:text==nil ? nil:Array(chat),vision:chat.contains("视觉"),images:items.compactMap{images[$0.id]},
                                   localName:local ? id:nil,maxContext:id==LANAccess.alias ? nil:text?.maxContext)
            if local,id != LANAccess.alias {
                // A name can be shared across output types. Publish only routable
                // entries and keep the actual file, API host and credentials local.
                let variants:[Object]=items.map { item in
                    let output=Self.modality(item),labels=item.badges,title=item.displayTitle(labels)
                    let name=title.isEmpty || title.firstMatch(of:#/(?i)^(?:[a-z]:|file:|\/|~\/)|\\|(?:^|\/)\.\.\//#) != nil ? id:title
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

    private static func chatInputs(_ body:Object,route:String)->Set<String> {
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

    static func usesReasoning(_ body:Object)->Bool {
        let reasoning=body["reasoning"] as? Object,template=body["chat_template_kwargs"] as? Object
        let effort=firstValue(body["reasoning_effort"],reasoning?["effort"],body["think"],
                              body["enable_thinking"],template?["enable_thinking"],template?["reasoning_effort"])
        if let level=effort as? String {return ["minimal","low","medium","high","xhigh"].contains(level)}
        if effort==nil,let type=(body["thinking"] as? Object)?["type"] as? String {
            return type=="enabled" || type=="adaptive"
        }
        if let value=effort ?? firstValue(body["thinking"],reasoning?["enabled"]) {
            guard let flag=value as? NSNumber else{return false}
            return CFGetTypeID(flag)==CFBooleanGetTypeID() && flag.boolValue
        }
        let value=firstValue(body["reasoning_budget_tokens"],body["thinking_token_budget"],body["thinking_budget"],body["thinking_budget_tokens"])
        guard let number=value as? NSNumber,CFGetTypeID(number) != CFBooleanGetTypeID(),let budget=Int32(exactly:number) else{return false}
        return budget>0
    }

    // Estimate only the text budget. Inline media is not text and a completion
    // batch needs room for its longest prompt, not the sum of all prompts.
    private static func contextDemand(_ body:Object,route:String)->(needed:Int,continuation:Bool) {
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
        return (max(requested,(input+2)/3+(Catalog.tokenLimit([output]) ?? 0)),continuation)
    }

    private func preferred(_ matches:[LocalModel])throws->LocalModel {
        guard let first=matches.first else{throw Rejection.route}
        if first.id==current.id {return first}
        for key in recent {
            if let item=matches.first(where:{$0.id==key}) {return item}
        }
        return first
    }

    private func adaptiveChoice(_ models:[LocalModel],demand:(needed:Int,continuation:Bool)?,low:Bool,reason:Bool,excluding failedID:String?)throws->LocalModel {
        var candidates=models
        if let demand {
            var fit=[LocalModel](),possible=[LocalModel]()
            for model in models {
                if let limit=contextLimit(model),limit>0 {
                    guard limit>=demand.needed else{continue}
                    fit.append(model)
                }
                possible.append(model)
            }
            if !fit.isEmpty && demand.needed>8192 {candidates=fit}
            else if !possible.isEmpty {candidates=possible}
            else {
                guard failedID==nil else{throw Rejection.route}
                return try preferred(models)
            }
        }
        if reason {
            let capable=candidates.filter{$0.capabilityLabels.contains("思考")}
            if !capable.isEmpty {candidates=capable}
        }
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
            return item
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
            let tools = !image && Self.usesTools(body),reason = !image && Self.usesReasoning(body)
            let adaptive=id==LANAccess.alias && (image || Self.canActivate(body,route:route))
            if !adaptive,failedID != nil {throw Rejection.route}
            let demand=adaptive && !image ? Self.contextDemand(body,route:route):nil
            // Native references and token IDs are meaningful only to the original engine.
            if owner != nil || (route=="/v1/responses" && Self.nonempty(body["previous_response_id"])) ||
                (route=="/api/generate" && (body["context"] as? [Any])?.isEmpty==false) {
                guard failedID==nil else{throw Rejection.route}
                let choices=candidates.filter(accepts)
                let original=try preferred(owner.map{choices.filter($0)} ?? choices)
                let caps=original.capabilityLabels
                guard inputs.isSubset(of:caps) || Self.inputLabels.isDisjoint(with:caps) else{throw Rejection.route}
                if let demand,let limit=contextLimit(original),limit>0,demand.needed>limit {throw Rejection.route}
                return original
            }
            let low=adaptive && lowMemory()
            // Keep the admitted target while it still fits, even if another request just switched engines.
            let preferredItem=queued ?? current
            if failedID==nil,accepts(preferredItem) {
                let caps=preferredItem.capabilityLabels
                if inputs.isSubset(of:caps) && (!tools || caps.contains("工具")) &&
                    (!reason || caps.contains("思考")) {
                    if !adaptive {return preferredItem}
                    let fits=demand.map{$0.needed <= (contextLimit(preferredItem) ?? 8192)} ?? true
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
            if reason {
                let capable=matches.filter{$0.capabilityLabels.contains("思考")}
                if !capable.isEmpty {matches=capable}
            }
            return try preferred(matches)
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
