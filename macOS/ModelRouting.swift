import Foundation

// Image input may be vision, reference images for edits, or both. The two
// image flags distinguish generation from an edit-only pipeline.
func publishedModel(_ id:String,chat:[String]?,vision:Bool,images:[ImageOptions],
                    localName:String?=nil,maxContext:Int?=nil)->Object {
    let generate=images.contains{!$0.isVideo && !$0.requiresInput},edit=images.contains{!$0.isVideo && $0.referenceLimit>0}
    let video=images.contains{$0.isVideo}
    let input=vision || images.contains(where:{$0.referenceLimit>0}) ? ["text","image"]:["text"]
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

// Only public model names cross the wire. Keep the exact catalog identity with
// each accepted request so a later picker change cannot retarget its usage.
struct LocalRouting {
    let current:LocalModel
    let choices:[LocalModel]
    private let imageModels:[LocalModel]
    private let ambiguousText:Set<String>
    private let recent:[String]
    var images=[String:ImageOptions]()
    let prepare:@MainActor (String,Bool,Bool) async -> EngineRoute?
    let record:(UsageCount,LocalModel)->Void

    init(current:LocalModel,models:[LocalModel],preferences:UserDefaults,
         prepare:@escaping @MainActor (String,Bool,Bool) async -> EngineRoute?,
         record:@escaping (UsageCount,LocalModel)->Void) {
        self.current=current
        self.prepare=prepare
        self.record=record
        recent=preferences.stringArray(forKey:"recentEngines") ?? []
        // Each endpoint resolves names within its own output modality.
        func modality(_ item:LocalModel)->String {item.isVideo ? "video":item.isImage ? "image":"text"}
        let grouped=Dictionary(grouping:models,by:modality).mapValues{Dictionary(grouping:$0,by:\.name)}
        ambiguousText=Set(grouped["text"]?.compactMap{$0.value.count>1 ? $0.key:nil} ?? [])
        choices=[current]+models.filter {item in
            !item.name.isEmpty && item.name != LANAccess.alias &&
                (item.name != current.name || modality(item) != modality(current)) &&
                grouped[modality(item)]?[item.name]?.count==1
        }
        imageModels=(current.isImage ? [current]:[])+models.filter {
            $0.isImage && !$0.name.isEmpty && $0.id != current.id && $0.name != LANAccess.alias
        }
        for model in choices where model.isImage {
            images[model.id]=ImageOptions(model,preferences:preferences)
        }
    }

    static func ollama(_ model:LocalModel)->Bool {model.backend == .ollama || model.backend == .external}
    func listing(_ ids:[String],local:Bool=false)->[Object] {
        // Resolve detail requests without materializing every other catalog row.
        let groups=ids.count>1 ? Dictionary(grouping:choices,by:\.name):nil
        return ids.compactMap {id in
            let items:[LocalModel]
            if id==LANAccess.alias {items=choices}
            else if let groups {items=groups[id] ?? []}
            else {items=choices.filter{$0.name==id}}
            guard !items.isEmpty else{return nil}
            let text=items.first{!$0.isImage && $0.capabilityLabels.contains("工具")} ?? items.first{!$0.isImage}
            let vision=items.contains{!$0.isImage && $0.capabilityLabels.contains("视觉")}
            var name=local ? id:nil
            if local,id != LANAccess.alias,let item=text ?? items.first {
                // Engine metadata sometimes contains a checkpoint path instead of a title.
                let title=item.title
                if !title.isEmpty,title.firstMatch(of:#/(?i)^(?:[a-z]:|file:|\/|~\/)|\\|(?:^|\/)\.\.\//#)==nil {
                    name=title
                }
            }
            return publishedModel(id,chat:text?.capabilityLabels,vision:vision,images:items.compactMap{images[$0.id]},
                                  localName:name,maxContext:id==LANAccess.alias ? nil:text?.maxContext)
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

    private static func hasImage(_ body:Object,route:String)->Bool {
        func nonempty(_ value:Any?)->Bool {
            (value as? String)?.contains(where:{!$0.isWhitespace})==true
        }
        func references(_ item:Object)->Bool {
            (item["images"] as? [Any])?.contains(where:nonempty)==true
        }
        if route=="/api/generate" {return references(body)}
        if route=="/api/chat" {return containsObject(body["messages"],matching:references)}
        guard route=="/v1/chat/completions" || route=="/v1/responses" else{return false}
        func picture(_ item:Object)->Bool {
            guard item["type"] as? String=="image_url" || item["type"] as? String=="input_image" else{return false}
            let image=item["image_url"]
            return nonempty((image as? Object)?["url"] ?? image) || nonempty(item["file_id"])
        }
        let responses=route=="/v1/responses"
        return containsObject(body[responses ? "input":"messages"]) { item in
            picture(item) || containsObject(item["content"],matching:picture) ||
                (responses && toolOutput(item["type"] as? String) && containsObject(item["output"],matching:picture))
        }
    }

    private static func firstValue(_ values:Any?...)->Any? {
        values.lazy.compactMap{$0}.first{!($0 is NSNull)}
    }

    private static func usesTools(_ body:Object)->Bool {
        if firstValue(body["tool_choice"],body["function_call"]) as? String=="none" {return false}
        if containsObject(body["tools"]) || containsObject(body["functions"]) {return true}
        // A follow-up may only supply tool results, without repeating the declarations.
        return containsObject(firstValue(body["messages"],body["input"])) { message in
            let role=message["role"] as? String,type=message["type"] as? String
            if role=="tool" || role=="function" || toolOutput(type) || type=="function_call" || type=="custom_tool_call" {return true}
            return role=="assistant" && (containsObject(message["tool_calls"]) ||
                ((message["function_call"] as? Object)?["name"] as? String)?.isEmpty==false)
        }
    }

    private static func usesReasoning(_ body:Object)->Bool {
        let reasoning=body["reasoning"] as? Object,template=body["chat_template_kwargs"] as? Object
        let effort=firstValue(body["reasoning_effort"],reasoning?["effort"],body["think"],
                              body["enable_thinking"],template?["enable_thinking"],template?["reasoning_effort"])
        if let level=effort as? String {return ["minimal","low","medium","high","xhigh"].contains(level)}
        guard let flag=(effort ?? firstValue(body["thinking"],reasoning?["enabled"])) as? NSNumber else{return false}
        return CFGetTypeID(flag)==CFBooleanGetTypeID() && flag.boolValue
    }

    func target(_ id:String?,route:String,body:Object)throws->LocalModel {
        let image=ImageOptions.isMedia(route),video=route==ImageOptions.video
        guard body[video ? "image_model":"video_model"]==nil else{throw Rejection.bad}
        if let requested=body["text_model"] {
            guard route=="/v1/chat/completions",id==LANAccess.alias,body["image_model"]==nil,
                  let name=requested as? String,name != LANAccess.alias,!name.trimmingCharacters(in:.whitespacesAndNewlines).isEmpty
            else{throw Rejection.bad}
            guard !ambiguousText.contains(name),let item=choices.first(where:{!$0.isImage && $0.name==name})
            else{throw Rejection.route}
            if Self.hasImage(body,route:route),item.capabilityLabels.contains("文本"),!item.capabilityLabels.contains("视觉") {
                throw Rejection.route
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
        if id==LANAccess.alias || (image && id==nil) {
            let native=route.hasPrefix("/api/")
            func accepts(_ item:LocalModel)->Bool {
                if image {return images[item.id]?.supports(body,route:route)==true}
                return !item.isImage && (!native || Self.ollama(item))
            }
            let visualInput = !image && Self.hasImage(body,route:route)
            let tools = !image && Self.usesTools(body),reason = !image && Self.usesReasoning(body)
            // Prefer the current model without walking the catalog for every request.
            if accepts(current) {
                if !visualInput && !tools && !reason {return current}
                let caps=current.capabilityLabels
                if (!visualInput || caps.contains("视觉")) && (!tools || caps.contains("工具")) &&
                    (!reason || caps.contains("思考")) {return current}
            }
            var matches=choices.filter(accepts)
            if visualInput {
                // Some local services publish no input capabilities. Keep those as a last
                // resort, but never wake a known text-only model for a One vision request.
                let visual=matches.filter{$0.capabilityLabels.contains("视觉")}
                matches=visual.isEmpty ? matches.filter{!$0.capabilityLabels.contains("文本")}:visual
            }
            if tools {
                let capable=matches.filter{$0.capabilityLabels.contains("工具")}
                if !capable.isEmpty {matches=capable}
            }
            if reason {
                let capable=matches.filter{$0.capabilityLabels.contains("思考")}
                if !capable.isEmpty {matches=capable}
            }
            if matches.first?.id==current.id {return current}
            for key in recent {
                if let item=matches.first(where:{$0.id==key}) {return item}
            }
            guard let first=matches.first else{throw Rejection.route}
            return first
        }
        guard let id else{return current}
        guard !id.isEmpty else{throw Rejection.route}
        if image {return try namedImage(id,video:video)}
        if let exact=choices.first(where:{$0.name==id && !$0.isImage}) {return exact}
        // A duplicate exact ID needs a manual selection, not a different Ollama model.
        guard !ambiguousText.contains(id) else{throw Rejection.route}
        let aliases=choices.filter{Self.ollama($0) && (id+":latest"==$0.name || $0.name+":latest"==id)}
        guard aliases.count==1 else{throw Rejection.route}
        return aliases[0]
    }

    private func namedImage(_ id:String,video:Bool,unique:Bool=false)throws->LocalModel {
        guard id.utf8.count<=1024,!id.hasPrefix("/"),!id.contains("|") else{throw Rejection.route}
        if let exact=choices.first(where:{$0.name==id && $0.isImage && $0.isVideo==video}) {
            guard !unique || imageModels.filter({$0.isVideo==video && $0.name==id}).count==1 else{throw Rejection.route}
            return exact
        }
        let key=LocalModel.imageKey(id)
        guard !key.isEmpty else{throw Rejection.route}
        let matches=imageModels.filter{$0.isVideo==video && $0.matchesImageKey(key)}
        guard matches.count==1,images[matches[0].id] != nil else{throw Rejection.route}
        return matches[0]
    }
}
