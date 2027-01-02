// cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift Tests/MLXCatalog.swift | swift -
private func checkLateGGUFTemplate() throws {
    let file=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString+".gguf")
    defer {try? fm.removeItem(at:file)}
    func u32(_ n:Int)->Data {withUnsafeBytes(of:UInt32(n).littleEndian){Data($0)}}
    func u64(_ n:Int)->Data {withUnsafeBytes(of:UInt64(n).littleEndian){Data($0)}}
    func str(_ s:String)->Data {u64(s.utf8.count)+Data(s.utf8)}
    let template=str("tokenizer.chat_template")+u32(8)+str("tools tool_calls enable_thinking")
    var vocab=str("tokenizer.ggml.tokens")+u32(9)+u32(8)+u64(100000)
    let word=str("0123456789")
    for _ in 0..<99999 {vocab.append(word)}
    vocab+=u64(template.count)+template
    func write(_ fields:[Data])throws->Data {
        var bytes=Data("GGUF".utf8)+u32(3)+u64(1)+u64(fields.count+1)
        bytes+=str("general.architecture")+u32(8)+str("llama")
        for field in fields {bytes.append(field)}
        bytes+=str("w")+u32(1)+u64(1)+u32(0)+u64(0)
        bytes+=Data(count:(32-bytes.count%32)%32+4)
        try bytes.write(to:file)
        return bytes
    }
    let model=LocalModel(backend:.gguf,name:"Orbit-7B",path:file.path),cache=Catalog.SwitchHeaders()
    for fields in [[template,vocab],[vocab,template]] {
        let data=try write(fields)
        precondition(Catalog.inspectedGGUF(model,headers:cache)?.capabilities==["文本","工具","思考"])
        precondition(Catalog.inspectedGGUF(model,headers:cache)?.reasoningLevels==["none","on"])
        try data.dropLast().write(to:file)
        precondition(Catalog.inspectedGGUF(model,headers:cache)==nil)
    }
    _=try write([vocab])
    precondition(Catalog.inspectedGGUF(model)?.capabilities?.contains("工具") != true)
}
func checkMLXCatalog() throws {
    try checkLateGGUFTemplate()
    for prefix in ["language_model.model","model.language_model"] {
        let mixed:Object=["mode":"mxfp8","bits":8,prefix+".layers.0.mlp.down_proj":["mode":"nvfp4","bits":4] as Object,
                          "vision_model.model.layers.0.q_proj":["mode":"fp16"],"draft.language_model.layers.0.q_proj":["mode":"int8"]]
        precondition(ModelRules.layerPrecisions(["quantization":mixed])==["MXFP8","NVFP4"])
    }
    let engines=["llama-server-cuda12.exe","llama-server-avx2.exe","koboldcpp-windows-cuda.exe",
                 "org/llama-server_CUDA12.4:latest","koboldcpp-1.84.1-vulkan.exe"]
    let names=["llama-server-Qwen4","Qwen4-cuda12","koboldcpp/Atlas-7B","LLAMA-3.2"]
    let binaries=(engines+names).map{["id":$0,"object":"model","servicePort":14210] as Object}
    precondition(Set(Catalog.serviceModels(.compatible,["models":binaries]).map(\.name))==Set(names))
    let badges=try JSONDecoder().decode([[String]].self,from:Data(contentsOf:URL(fileURLWithPath:"Tests/model-badges.json")))
    for row in badges {
        precondition(LocalModel.compactBadge(row[0])==row[1],row[0])
    }
    for row in try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Tests/model-titles.json"))) as! [[Any]] {
        let model=LocalModel(backend:.mlx,name:row[0] as! String)
        let title=model.displayTitle(row[1] as! [String])
        precondition(title==row[2] as! String,"\(model.name) → \(title)")
    }
    precondition(Catalog.features(["capabilities":["text","tool_use","tool_calling","function_calling"]])==["文本","工具"])
    precondition(Catalog.features(["capabilities":["tools":false,"tool_calling":true],
        "chat_template":"tools and tool_calls","supported_parameters":["tools"]])==["文本"])
    var serviceInfo:Object=["name":"cached","size":Int64(42),"digest":"digest","servicePort":14210,
                            "capabilities":["completion","tools","thinking"]]
    let previous=Catalog.serviceModels(.external,["models":[serviceInfo]])
    let bareTags:[Object]=[["model":"embeddinggemma:latest","size":42],
        ["name":"multilingual-e5-large:latest","size":42,"capabilities":[]],
        ["name":"whisper-small:chat","size":42,"capabilities":["completion"]]]
    precondition(Catalog.serviceModels(.external,["models":bareTags]).map(\.name)==["whisper-small:chat"])
    serviceInfo.removeValue(forKey:"capabilities")
    let unchanged=Catalog.serviceModels(.external,["models":[serviceInfo]],previous:previous)
    precondition(unchanged.first?.capabilities==["文本","工具","思考"])
    var stale=previous[0]
    stale.notes=["Q4_K_M"]
    stale.detectedTags=["abliterated"]
    stale.layerPrecisions=["Q4_K_M","Q6_K"]
    stale.maxContext=32768
    var detail=stale
    detail.readMetadata(["capabilities":["completion"]],refreshingService:true)
    precondition(detail.badges==stale.badges)
    detail.readMetadata(["quantization":["mode":"nvfp4","bits":4] as Object,"tags":[] as [String]],refreshingService:true)
    detail.maxContext=131072
    let repaired=stale.refreshingDisplay(from:detail)
    precondition(repaired.notes==["NVFP4"] && repaired.layerPrecisions==nil && !repaired.badges.contains("ABLITERATED"))
    precondition(repaired.maxContext==131072 && repaired.usageID==stale.usageID && repaired.capabilities==["文本"])
    detail.manifestDigest="different"
    precondition(stale.refreshingDisplay(from:detail)==stale)
    func live(_ fields:Object)->LocalModel {
        let row=fields.merging(["id":"Atlas-7B","servicePort":14211,"owned_by":"local"]){a,_ in a}
        return Catalog.serviceModels(.compatible,["models":[row]])[0]
    }
    let loaded=live(["capabilities":["completion","vision","tools"],"context_length":32768])
    let changed=loaded.refreshingDisplay(from:live(["capabilities":["completion"],"context_length":4096]))
    precondition(changed.capabilities==["文本"] && changed.maxContext==4096 && changed.serviceContext==4096)
    precondition(loaded.refreshingDisplay(from:live([:]))==loaded)
    precondition(loaded.refreshingDisplay(from:live(["owned_by":"other","context_length":4096]))==loaded)
    let initial=live(["digest":String(repeating:"a",count:64),"size_bytes":1234,"context_length":32768,
                      "capabilities":["completion","tools","vision"]])
    precondition(initial.refreshingDisplay(from:live([:]))==initial)
    let replacement=live(["digest":String(repeating:"b",count:64),"size_bytes":1234,"context_length":4096,
                          "capabilities":["completion"]])
    let swapped=initial.refreshingDisplay(from:replacement)
    precondition(swapped==replacement && swapped.usageID==initial.usageID && !swapped.matchesSource(of:initial))
    let resized=live(["size_bytes":1234,"context_length":8192]).refreshingDisplay(from:live(["size_bytes":4567]))
    precondition(resized.size==4567 && resized.serviceContext==nil && resized.maxContext==nil)
    let diskCopy=LocalModel(backend:.ollama,name:stale.name,path:"/test",notes:["MXFP8"],size:42,
                            manifestDigest:"digest",modelFormat:"MLX",layerPrecisions:["MXFP8","NVFP4"])
    let rediscovered=Catalog.merge([diskCopy],["models":[serviceInfo]],nil,previous:[stale])
    precondition(rediscovered.count==1 && rediscovered[0].usageID==diskCopy.usageID && rediscovered[0].notes==diskCopy.notes)
    precondition(rediscovered[0].layerPrecisions==diskCopy.layerPrecisions && rediscovered[0].detectedTags==nil)
    let sparse=serviceInfo.merging(["details":["quantization_level":"MXFP8"]]){_,new in new}
    let partial=Catalog.serviceModels(.external,["models":[sparse]],previous:rediscovered)[0]
    precondition(partial.modelFormat=="MLX" && partial.layerPrecisions==diskCopy.layerPrecisions)
    for disabled:Object in [["tools":false],["reasoning":["enabled":false]]] {
        serviceInfo["capabilities"]=disabled
        let refreshed=Catalog.serviceModels(.external,["models":[serviceInfo]],previous:previous)
        precondition(refreshed.first?.capabilities==["文本"])
        var local=LocalModel(backend:.ollama,name:"local",capabilities:previous.first?.capabilities)
        local.readMetadata(serviceInfo)
        precondition(local.capabilities==["文本"])
    }
    let api:[Object]=[
        ["id":"tools","capabilities":["input":["text","image"],"output":["text","video"]],"supported_parameters":["tools"]],
        ["id":"vision","modalities":["input":["text","image"],"output":["text"]]],
        ["id":"text","modalities":["text","image"],"input_modalities":["text"]],
        ["id":"film","task":"text-to-video"],["id":"video-worker","capabilities":["video_generation"]],
        ["id":"paint","capabilities":["input":["text"],"output":["image"]]],
        ["id":"movie","modalities":["input":["text"],"output":["video"]]],
        ["id":"draw","architecture":["output_modalities":[]],"output_modalities":["image"]],
        ["id":"clip","output_modalities":[],"modalities":["output":["video"]]],
        ["id":"edit","modalities":["output":[]],"capabilities":["output":["image"]]]]
    let endpoints=Catalog.serviceModels(.compatible,["models":api.map{$0.merging(["servicePort":14211]){a,_ in a}}])
    precondition(endpoints.map(\.name)==["tools","vision","text"])
    precondition(endpoints.map(\.capabilities)==[["文本","视觉","工具"],["文本","视觉"],["文本"]])
    let fixtures=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Tests/model-capabilities.json"))) as! [String:[[Any]]]
    for row in fixtures["contextLimits"]! {
        precondition(Catalog.contextLimit(row[1] as? Object)==row[2] as? Int,row[0] as! String)
    }
    for row in fixtures["reasoningLevels"]! {
        var item=LocalModel(backend:.compatible,name:row[0] as! String)
        item.readMetadata(row[1] as! Object)
        precondition(item.reasoningLevels==row[2] as? [String],item.name)
        precondition(item.defaultReasoningLevel==row[3] as? String,item.name)
        precondition(item.capabilityLabels.contains("思考")==row[4] as? Bool,item.name)
        item.readMetadata(["supports_reasoning":false])
        precondition(item.reasoningLevels==[] && item.defaultReasoningLevel==nil && !item.capabilityLabels.contains("思考"))
    }
    for row in fixtures["metadata"]! {
        var item=LocalModel(backend:.compatible,name:row[0] as! String)
        item.readMetadata(row[1] as! Object)
        precondition(item.capabilities==row[2] as? [String],item.name)
    }
    for row in fixtures["variants"]! {
        var item=LocalModel(backend:.studio,name:row[0] as! String)
        item.readMetadata(row[1] as! Object)
        if item.badges.contains("ONNX") {precondition(item.agentFeatures(item.badges).contains("ONNX"))}
        precondition(item.name==row[0] as! String && item.title==row[2] as! String && item.badges==row[3] as! [String],"\(item.name) -> \(item.title) / \(item.badges)")
    }
    let services=fixtures["services"]!
    let base:Object=["name":"Orbit-7B","size":42,"digest":"a","servicePort":17889,"details":["quantization_level":"Q4_K_M"]]
    var tagged=Catalog.serviceModels(.external,["models":[base.merging(["tags":["abliterated","DFlash2"]]){$1}]])[0]
    tagged.layerPrecisions=["Q4_K_M","Q6_K"]
    for row in fixtures["serviceTags"]! {
        let fields=row[0] as! Object,expected=["Ollama 服务","Q4_K_M","Q6_K"]+(row[1] as! [String])
        let fresh=Catalog.serviceModels(.external,["models":[base.merging(fields){$1}]],previous:[tagged])[0]
        precondition(fresh.badges==expected && fresh.id==tagged.id,"\(fields) -> \(fresh.badges)")
        var detail=tagged
        detail.readMetadata(fields,refreshingService:true)
        precondition(tagged.refreshingDisplay(from:detail).badges==expected,"\(fields) -> \(detail.badges)")
    }
    let rows=services.map{($0[1] as! Object).merging(["id":$0[0],"servicePort":14212]){a,_ in a}}
    let listed=Catalog.serviceModels(.compatible,["models":rows])
    let accepted=listed.map(\.name)
    precondition(accepted==services.filter{$0[2] as! Bool}.map{$0[0] as! String},"\(accepted)")
    precondition(listed.first{$0.name=="PolyStrata"}?.title=="Qwen4 35B-A3B")
    let aliasRows:[Object]=[
        ["id":"qwen4-35b-a3b","type":"engine","servicePort":14212],
        ["id":"qwen4-35b-a3b","owned_by":"polystrata","display_name":"PolyStrata","servicePort":14212],
        ["id":"llama.cpp","display_name":"Llama-3.2-3B","size_bytes":Int64(8_000_000_000),"servicePort":14213,
         "digest":"sha256:"+String(repeating:"A",count:64)]]
    let aliasModels=Catalog.serviceModels(.compatible,["models":aliasRows])
    precondition(aliasModels.last?.size==8_000_000_000 && aliasModels.last?.manifestDigest==String(repeating:"a",count:64))
    precondition(aliasModels.map(\.title)==["Qwen4 35B-A3B","Llama-3.2 3B"] && aliasModels.last?.name=="llama.cpp")
    let scoped:[Object]=[
        ["id":"vec","task":"embedding","servicePort":14212],["id":"same","root":"vec","servicePort":14212],
        ["id":"via","alias_of":"vec","servicePort":14213],["id":"same","root":"vec","servicePort":14213],
        ["id":"vec","task":"embedding","servicePort":14214],["id":"vec","type":"llm","servicePort":14214],
        ["id":"adapter","root":"vec","servicePort":14214]]
    let byPort=Catalog.serviceModels(.compatible,["models":scoped])
    precondition(byPort.map(\.name)==["via","same","vec","adapter"] && byPort.first{$0.name=="same"}?.servicePort==14213)
    let runtimes:[Object]=[["name":"runner","type":"runtime","size":14],["name":"fake","size":true]]
    precondition(Catalog.serviceModels(.external,["models":runtimes]).isEmpty)
    let studioRows:[Object]=[["key":"LM Studio","type":"llm"],["key":"MLX","type":"llm","size_bytes":400],
        ["key":"vectors","type":"llm","task":"embedding"],["key":"video-worker","type":"llm","output_modalities":["video"]],
        ["key":"broken","type":"llm","state":["value":" FAILED "]]]
    precondition(Catalog.serviceModels(.studio,["models":studioRows]).map(\.name)==["MLX"])
    let admission=fixtures["catalogAdmission"]!
    for (backend,field) in [(Backend.external,"name"),(.studio,"key"),(.compatible,"id")] {
        let rows=admission.map { row in
            (row[1] as! Object).merging([field:row[0],"size":512,"size_bytes":512,"servicePort":14217,"type":"llm"]){a,_ in a}
        }
        let names=Catalog.serviceModels(backend,["models":rows]).map(\.name)
        precondition(names==admission.filter{$0[2] as! Bool}.map{$0[0] as! String},"\(backend): \(names)")
    }
    precondition(Catalog.ollamaCompletion([:],listing:false))
    precondition(!Catalog.ollamaCompletion(["capabilities":["embedding"]],listing:false))
    let quantized=LocalModel(backend:.mlx,name:"qwen4-35b-a3b-mlx-4bit",notes:["4bit"])
    let service=LocalModel(backend:.ollama,name:"qwen4:35b-a3b-dflash2-nvfp4")
    precondition(quantized.title=="Qwen4 35B-A3B" && quantized.title==service.title)
    precondition(quantized.badges==["MLX","4bit"] && service.badges==["Ollama","MLX","NVFP4","DFlash2"])
    precondition(quantized.usageID != service.usageID && quantized.name=="qwen4-35b-a3b-mlx-4bit")
    var mixedExport=service
    mixedExport.modelFormat="MLX"
    let info=fixtures["variants"]!.first{$0[0] as? String==service.name}![1] as! Object
    mixedExport.readMetadata(info)
    precondition(mixedExport.badges==["Ollama","MLX","NVFP4","MXFP8","DFlash2"])
    precondition(mixedExport.title=="Qwen4 35B-A3B")
    precondition(mixedExport.name==service.name && mixedExport.usageID==service.usageID)
    let mixedRows=[ModelListItem(mixedExport)]
    for query in ["4bit","8bit","MXFP8","NVFP4"] {
        precondition(ModelListItem.results(mixedRows,query:query,selectedID:nil).count==1,query)
    }
    let splashName="Qwen4-35B-A3B-MLX-NVFP4-Abliterated65"
    let oldSplash=LocalModel(backend:.splash,name:splashName,notes:["MXFP8","DFlash2"],modelFormat:"MLX")
    let restoredSplash=try JSONDecoder().decode(LocalModel.self,from:JSONEncoder().encode(oldSplash))
    var mlx=LocalModel(backend:.mlx,name:splashName)
    mlx.readMetadata(["quantization":["mode":"mxfp8","bits":8,"model.language_model.layers.0.mlp.down_proj":["mode":"nvfp4"]]])
    let fresh=AppleCLI.variant(mlx,.splash,"draft")
    precondition(fresh.id==oldSplash.id && fresh.usageID==oldSplash.usageID && fresh.layerPrecisions==["MXFP8","NVFP4"])
    precondition(fresh.badges==restoredSplash.badges && fresh.title==mixedExport.title)
    let pair=[mixedExport,fresh].map(ModelListItem.init)
    precondition(pair.map(\.features)==["OLLAMA · MLX · NVFP4 · MXFP8 · DFLASH2","SPLASH · MLX · NVFP4 · MXFP8 · ABLITERATED · DFLASH2"])
    precondition(pair[0].id != pair[1].id && fresh.usageID != mixedExport.usageID)
    for term in ["splash","去审查","消融","Abliterated","Abliterated65",splashName] {
        precondition(ModelListItem.results(pair,query:term,selectedID:nil).map(\.id)==[fresh.id],term)
    }
    var staleTag=LocalModel(backend:.compatible,name:"Orbit-7B",detectedTags:["Abliterated65"])
    precondition(staleTag.badges==["本机 API","ABLITERATED"])
    let onlyID=LocalModel(backend:.compatible,name:staleTag.name)
    precondition(staleTag.refreshingDisplay(from:onlyID)==staleTag)
    var adjustable=onlyID
    adjustable.readMetadata(["reasoning":["efforts":["low","high"],"default":"low"] as Object])
    precondition(adjustable.refreshingDisplay(from:onlyID).defaultReasoningLevel=="low")
    var restricted=onlyID
    restricted.readMetadata(["supports_reasoning":false])
    precondition(adjustable.refreshingDisplay(from:restricted).reasoningLevels==[])
    precondition(adjustable.refreshingDisplay(from:restricted).defaultReasoningLevel==nil)
    let profile=LocalModel(backend:.strata,name:"Orbit-7B",reasoningLevels:["low","high"])
    let server:Object=["id":profile.name,"servicePort":16601,"owned_by":"strata",
                       "reasoning":["efforts":["high","xhigh"],"default":"xhigh"] as Object]
    let combined=Catalog.merge([profile],nil,nil,["models":[server]],engines:[16601:.strata])
    precondition(combined.count==1 && combined[0].reasoningLevels==["high","xhigh"] && combined[0].defaultReasoningLevel=="xhigh")
    staleTag.readMetadata(["capabilities":["uncensored":false]])
    precondition(staleTag.badges==["本机 API"])
    let pinned=Catalog.serviceModels(.compatible,["models":[["id":splashName,"owned_by":"splash","servicePort":9090]]]).first!
    precondition(pinned.apiEngine==nil && pinned.id=="本机 API|9090|"+splashName && pinned.title==fresh.title)
    precondition(pinned.techniques==["SPLASH","本机 API","127.0.0.1:9090","MLX","NVFP4","ABLITERATED"])
    var card=service
    card.capabilities=["思考","text","TOOLS","视觉","图像","工具","视频","audio","reasoning","custom"]
    precondition(card.techniques==["OLLAMA","MLX","NVFP4","DFLASH2"])
    precondition(card.capabilityLabels==["文本","视觉","音频","视频","工具","思考","CUSTOM"])
    for (model,icon) in [
        (card,"square-text"),(pinned,"square-text"),
        (LocalModel(backend:.image,name:"Editor",capabilities:["图像编辑"]),"image"),
        (LocalModel(backend:.image,name:"LTX",imagePipeline:"ltx-mlx"),"video"),
        (LocalModel(backend:.compatible,name:"Local",capabilities:["text","vision","video"]),"square-text"),
        (LocalModel(backend:.compatible,name:"Local",capabilities:["图生视频"]),"video"),
        (LocalModel(backend:.compatible,name:"Local",capabilities:["文生图"]),"image"),
        (LocalModel(backend:.compatible,name:"Local"),"box")
    ] {
        precondition(model.outputIcon==icon && ModelListItem(model).icon==icon)
    }
    let gguf=LocalModel(backend:.gguf,name:"Llama-3.2-3B-Q4_K_M_Instruct")
    precondition(gguf.badges==["GGUF","Q4_K_M"] && gguf.title=="Llama-3.2 3B-Instruct")
    var abbreviated=LocalModel(backend:.gguf,name:"qwen4-35b-a3b-Q4_K_M",modelName:"Qwen4 35B")
    precondition(abbreviated.title=="Qwen4 35B-A3B")
    abbreviated.modelName="Qwen4 32B"
    precondition(abbreviated.title=="Qwen4 32B")
    precondition(LocalModel.searchKey("QWEN4 35B A3B")==LocalModel.searchKey(quantized.title))
    precondition(LocalModel.searchKey("version2.5") != LocalModel.searchKey("version25"))
    let list=[quantized,service,abbreviated].map(ModelListItem.init)
    let filtered=ModelListItem.results(list,query:"QWEN4 35B A3B",selectedID:service.id)
    // The GGUF's original filename stays searchable even when its metadata overrides the title.
    precondition(filtered.map(\.id)==[service.id,quantized.id,abbreviated.id])
    precondition(ModelListItem.results(list,query:"4bit",selectedID:nil).map(\.id)==[quantized.id,service.id,abbreviated.id])
    precondition(ModelListItem.results(list,query:"Q4_K_M",selectedID:nil).map(\.id)==[abbreviated.id])
    precondition(ModelListItem.results(list,query:"Qwen4 32B",selectedID:nil).map(\.id)==[abbreviated.id])
    precondition(ModelListItem.results(list,query:"   ",selectedID:nil).map(\.id)==list.map(\.id))
    precondition(quantized.displayTitle(["MLX"])=="Qwen4 35B-A3B-4bit" && quantized.title=="Qwen4 35B-A3B")
    let slug="qwen4-35b-a3b-abliterated-ud-q4-k-xl"
    let strata=LocalModel(backend:.strata,name:slug,capabilities:["文本","视觉"])
    let restored=try JSONDecoder().decode(LocalModel.self,from:JSONEncoder().encode(strata))
    precondition(restored.badges==["Strata","UD-Q4_K_XL","ABLITERATED"] && restored.title=="Qwen4 35B-A3B")
    precondition(restored.displayTitle(["STRATA","UD-Q4_K_XL"])=="Qwen4 35B-A3B-Abliterated")
    precondition(restored.name==slug && restored.id==strata.id && restored.capabilityLabels==["文本","视觉"])
    let variants=[quantized,restored].map(ModelListItem.init)
    precondition(variants[1].features=="STRATA · UD-Q4_K_XL · ABLITERATED")
    for query in [slug,"abliterated","去审查","UD-Q4_K_XL","UD-4BIT","ud 4bit"] {
        precondition(ModelListItem.results(variants,query:query,selectedID:nil).map(\.id)==[strata.id])
    }
    precondition(ModelListItem.results(variants,query:"4bit",selectedID:nil).map(\.id)==[quantized.id,strata.id])
    precondition(ModelListItem.results(variants,query:restored.title,selectedID:strata.id).map(\.id)==[strata.id,quantized.id])
    let apiVariant=LocalModel(backend:.compatible,name:"alias",notes:["GSQ-RCO-IQ2-CH"],modelName:"hy4.1-flash_Uncensored")
    precondition(apiVariant.badges==["本机 API","GSQ-RCO-IQ2_CH","ABLITERATED"] && apiVariant.title=="HY4.1-Flash")
    var declared=LocalModel(backend:.compatible,name:"Orbit-7B-Q4-K-M-DFlash2")
    declared.readMetadata(["capabilities":["text","uncensored","abliterated","tools","vision"]])
    let apiRow=ModelListItem(declared)
    precondition(apiRow.features=="本机 API · Q4_K_M · ABLITERATED · DFLASH2" && apiRow.inputs=="文本 · 视觉 · 工具")
    precondition(LocalModel(backend:.mlx,name:"abliterated/test-notuncensored").badges==["MLX"])
    precondition(!LocalModel(backend:.image,name:"flux-abliterated").badges.contains("ABLITERATED"))
    for (suffix,labels) in [("(Abliterated) [UD-Q4_K_XL]",["UD-Q4_K_XL","ABLITERATED"]),
                            ("（去审查）【UD-Q4-K-XL】",["UD-Q4_K_XL","ABLITERATED"]),
                            ("(MLX) [NVFP4] 【DFlash2】",["MLX","NVFP4","DFlash2"]),
                            ("UD-4BIT",["UD-4BIT"]),("UD-4-bit",["UD-4BIT"]),("UD_4BIT",["UD-4BIT"])] {
        let item=LocalModel(backend:.compatible,name:"Orbit-7B "+suffix)
        precondition(item.badges==["本机 API"]+labels && item.title=="Orbit 7B",suffix)
    }
    for suffix in ["DFlash20-NVFP4X","DFlash2.1-NVFP4.2","(Uncensored Plus)","[Trial NVFP4 Demo]"] {
        let item=LocalModel(backend:.gguf,name:"Orbit-7B-"+suffix+"-Q4_K_M")
        precondition(item.badges==["GGUF","Q4_K_M"],suffix)
    }
    let root=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let folder=root.appendingPathComponent("中文 模型")
    try fm.createDirectory(at:folder,withIntermediateDirectories:true)
    defer {try? fm.removeItem(at:root)}
    func put(_ file:String,_ data:String="test") throws {
        try Data(data.utf8).write(to:folder.appendingPathComponent(file))
    }
    @discardableResult func weights(_ file:String,_ names:[String],dtype:String="U8",shape:[Int]=[1],bytes:Int=1) throws -> Int64 {
        var tensors=Object()
        for (i,name) in names.enumerated() {
            tensors[name]=["dtype":dtype,"shape":shape,"data_offsets":[i*bytes,(i+1)*bytes]] as Object
        }
        var header=try JSONSerialization.data(withJSONObject:tensors)
        while !header.count.isMultiple(of:8) {header.append(32)}
        var size=UInt64(header.count).littleEndian
        let data=withUnsafeBytes(of:&size){Data($0)}+header+Data(repeating:1,count:names.count*bytes)
        try data.write(to:folder.appendingPathComponent(file))
        return Int64(data.count)
    }
    try put("tokenizer.json")
    try weights("model.safetensors",["a","model.vision_tower.patch.weight"],dtype:"F16",bytes:2)
    try put("tokenizer_config.json",#"{"chat_template":"{{ messages }}"}"#)
    try put("preprocessor_config.json",#"{"image_processor_type":"PixtralImageProcessor"}"#)
    for disabled in [false,true] {
        try put("config.json",#"{"model_type":"mistral3","architectures":["Mistral3ForConditionalGeneration"],"text_config":{},"vision_config":{},"language_model_only":\#(disabled)}"#)
        let found=Catalog.inspectedSnapshot(folder,mistral:root.appendingPathComponent("mistralrs"))
        let expected=disabled ? ["文本"]:["文本","视觉"]
        precondition(found?.mlx.capabilities==expected && found?.mistral?.capabilities==expected)
        precondition(found?.mlx.mlxVision == !disabled)
    }
    try fm.removeItem(at:folder.appendingPathComponent("tokenizer_config.json"))
    try fm.removeItem(at:folder.appendingPathComponent("preprocessor_config.json"))
    try put("config.json",#"{"model_type":"llama","max_position_embeddings":8192}"#)
    let firstSize=try weights("model.safetensors",["a"])
    try put("chat_template.jinja","{% if tools %}{{ tool_calls }}{% endif %}{{ enable_thinking }}")
    precondition(Catalog.inspectedMLX(folder)?.capabilities==["文本","工具","思考"])
    precondition(Catalog.inspectedMLX(folder)?.reasoningLevels==["none","on"])
    try put("tokenizer_config.json",#"{"chat_template":[{"name":"default","template":"{{ messages }}"},{"name":"tool_use","template":"{{ tools }} {{ tool_calls }}"}]}"#)
    precondition(Catalog.inspectedMLX(folder)?.capabilities==["文本","工具","思考"])
    try put("chat_template.jinja","{{ messages }}")
    precondition(Catalog.inspectedMLX(folder)?.capabilities==["文本"])
    precondition(Catalog.inspectedMLX(folder)?.reasoningLevels==nil)
    try fm.removeItem(at:folder.appendingPathComponent("chat_template.jinja"))
    precondition(Catalog.inspectedMLX(folder)?.capabilities==["文本","工具"])
    try fm.createDirectory(at:folder.appendingPathComponent("chat_templates"),withIntermediateDirectories:true)
    try put("chat_templates/tool_use.jinja","{{ tools }} {{ tool_calls }}")
    let mainTemplate="{% if reasoning_effort in ['low','high'] %}{{ messages }}{% endif %}"
    for embedded:Any in [mainTemplate,[["name":"default","template":mainTemplate],
                                      ["name":"tool_use","template":"{{ enable_thinking }}"]]] {
        try JSONSerialization.data(withJSONObject:["chat_template":embedded]).write(to:folder.appendingPathComponent("tokenizer_config.json"))
        let mixed=Catalog.inspectedMLX(folder)
        precondition(mixed?.capabilities==["文本","工具","思考"])
        precondition(mixed?.reasoningLevels==["low","high"])
    }
    try put("tokenizer_config.json",#"{"chat_template":{"default":"{{ messages }}","tool_use":"{{ enable_thinking }}"}}"#)
    precondition(Catalog.inspectedMLX(folder)?.capabilities==["文本","工具"])
    try put("tokenizer_config.json",#"{"chat_template":"{{ enable_thinking }}"}"#)
    try put("chat_template.jinja","{{ messages }}")
    precondition(Catalog.inspectedMLX(folder)?.capabilities==["文本","工具"])
    try fm.removeItem(at:folder.appendingPathComponent("chat_template.jinja"))
    try fm.removeItem(at:folder.appendingPathComponent("chat_templates"))
    try fm.removeItem(at:folder.appendingPathComponent("tokenizer_config.json"))
    let models=Catalog.files([folder.path],defaults:false)
    precondition(models.count==1 && models[0].backend == .mlx && models[0].maxContext==8192)
    let generic=root.appendingPathComponent("model")
    try put("config.json",#"{"model_type":"qwen4","_name_or_path":"team/qwen4-35b-a3b-4bit"}"#)
    precondition(Catalog.inspectedMLX(folder)?.modelName==nil)
    try fm.copyItem(at:folder,to:generic)
    let hint=Catalog.inspectedMLX(generic)!
    precondition(hint.name=="model" && hint.title=="Qwen4 35B-A3B" && hint.badges==["MLX","4bit"])
    precondition(AppleCLI.family(hint)==nil)
    let engineFolder=root.appendingPathComponent("mlx_lm")
    try fm.copyItem(at:generic,to:engineFolder)
    precondition(Catalog.inspectedMLX(engineFolder)?.title==hint.title)
    try Data(#"{"model_type":"dflash","architectures":["DFlash2DraftModel"]}"#.utf8).write(to:engineFolder.appendingPathComponent("config.json"))
    precondition(Catalog.inspectedMLX(engineFolder)==nil)
    try fm.removeItem(at:engineFolder)
    let vectorFolder=root.appendingPathComponent("embeddinggemma-300m")
    try fm.copyItem(at:generic,to:vectorFolder)
    precondition(Catalog.inspectedMLX(vectorFolder)==nil)
    try Data(#"{"model_type":"gemma3_text","capabilities":["embedding","completion"]}"#.utf8).write(to:vectorFolder.appendingPathComponent("config.json"))
    precondition(Catalog.inspectedMLX(vectorFolder)?.name=="embeddinggemma-300m")
    try fm.removeItem(at:vectorFolder)
    try Data(#"{"model_type":"gemma3_text","_name_or_path":"google/embeddinggemma-300m"}"#.utf8).write(to:generic.appendingPathComponent("config.json"))
    precondition(Catalog.inspectedMLX(generic)==nil)
    try Data(#"{"model_type":"llama","_name_or_path":"/tmp/private/file2"}"#.utf8).write(to:generic.appendingPathComponent("config.json"))
    precondition(Catalog.inspectedMLX(generic)?.modelName==nil)
    try fm.removeItem(at:generic)
    for key in ["max_seq_len","max_context_length","max_model_len","max_sequence_length","n_positions"] {
        try put("config.json",#"{"model_type":"llama","max_position_embeddings":4096,"text_config":{"\#(key)":98000}}"#)
        precondition(Catalog.inspectedMLX(folder)?.contexts.last==98000.0/1024,key)
    }
    precondition(Catalog.contextLimit(["text_config":["max_context_length":true],"max_position_embeddings":8192])==8192)
    precondition(Catalog.contextLimit(["vision.context_length":512,"llama.context_length":16384,"max_seq_len":8192])==8192)
    precondition(Catalog.contextLimit(["vision.context_length":512,"llama.context_length":16384])==nil)
    precondition(Catalog.contextLimit(["llama.context_length":16384,"context_length":2048])==16384)
    precondition(Catalog.contextLimit(["vision.context_length":512,"text_config":["max_seq_len":8192]])==8192)
    try put("config.json",#"{"model_type":"llama","max_position_embeddings":8192}"#)
    func resolve(_ preferred:String?=nil)throws->URL {try MLXRuntime.resolve(models[0],preferredEnvironment:preferred,environment:[:],userHome:root)}
    func rejects(_ part:String) throws {
        do {_ = try resolve();preconditionFailure("unexpected successful resolution")}
        catch let e as Issue {precondition(e.message.contains(part),e.message)}
    }
    let project=root.appendingPathComponent("项目 A")
    let venv=project.appendingPathComponent(".venv")
    let tools=root.appendingPathComponent(".local/share/uv/tools")
    func entry(_ env:URL) throws -> URL {
        let bin=env.appendingPathComponent("bin")
        try fm.createDirectory(at:bin,withIntermediateDirectories:true)
        try Data("uv = test".utf8).write(to:env.appendingPathComponent("pyvenv.cfg"))
        let server=bin.appendingPathComponent("mlx_lm.server")
        try Data("#!/bin/sh\nexit 1".utf8).write(to:server)
        try fm.setAttributes([.posixPermissions:0o755],ofItemAtPath:server.path)
        let modules=env.appendingPathComponent("lib/python3.12/site-packages/mlx_lm/models")
        try fm.createDirectory(at:modules,withIntermediateDirectories:true)
        try Data("fixture".utf8).write(to:modules.appendingPathComponent("llama.py"))
        return server
    }
    _=try entry(folder.appendingPathComponent(".venv"))
    let unique="test_untrusted_arch"
    try Data("fixture".utf8).write(to:folder.appendingPathComponent(".venv/lib/python3.12/site-packages/mlx_lm/models/"+unique+".py"))
    precondition(MLXRuntime.engines(for:[unique],environment:[:],userHome:root).isEmpty)
    let tool=try entry(tools.appendingPathComponent("mlx-lm"))
    let local=try entry(venv)
    do {
        let vlm=tools.appendingPathComponent("mlx-vlm")
        let script=vlm.appendingPathComponent("bin/mlx_vlm.server")
        let module=vlm.appendingPathComponent("lib/python3.12/site-packages/mlx_vlm/models/llama")
        try fm.createDirectory(at:script.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.createDirectory(at:module,withIntermediateDirectories:true)
        try fm.copyItem(at:tool,to:script)
        try Data("fixture".utf8).write(to:module.appendingPathComponent("__init__.py"))
        try put("config.json",#"{"model_type":"llama","vision_config":{}}"#)
        try put("preprocessor_config.json",#"{"image_processor_type":"Fixture","auto_map":{"AutoProcessor":"custom.Fixture"}}"#)
        let stripped=Catalog.inspectedMLX(folder)!
        precondition(stripped.mlxVision==false && !stripped.capabilityLabels.contains("视觉"))
        try weights("model.safetensors",["a","model.visual.blocks.0.embed.weight"])
        let text=MLXRuntime.Architecture(type:"llama")
        let vision=Catalog.inspectedMLX(folder)!.mlxArchitecture!
        let matches=MLXRuntime.engines(for:[vision,text],environment:[:],userHome:root)
        precondition(vision.vision && matches[vision]==script && matches[text]==tool)
        let visual=try resolve()
        precondition(visual==script)
        try fm.removeItem(at:folder.appendingPathComponent("preprocessor_config.json"))
        let fallback=try resolve()
        precondition(fallback==tool)
        try fm.removeItem(at:vlm)
        try weights("model.safetensors",["a"])
        try put("config.json",#"{"model_type":"llama","max_position_embeddings":8192}"#)
    }
    func auto(_ env:[String:String])->String? {
        MLXRuntime.engines(for:["llama"],environment:env,userHome:root)["llama"]?.path
    }
    precondition(auto([:])==tool.path)
    precondition(auto(["VIRTUAL_ENV":venv.path])==local.path)
    precondition(auto(["UV_PROJECT_ENVIRONMENT":venv.path])==local.path)
    precondition(auto(["UV_TOOL_BIN_DIR":local.deletingLastPathComponent().path])==local.path)
    precondition(auto(["PIPX_BIN_DIR":local.deletingLastPathComponent().path])==local.path)
    let duplicateBins=MLXRuntime.serverBins(["PATH":"/usr/local/bin:/usr/local/bin","UV_TOOL_DIR":tools.path],root)
    precondition(Set(duplicateBins.map(\.path)).count==duplicateBins.count)
    let extra=try entry(root.appendingPathComponent("custom conda/envs/visual"))
    let envs=extra.deletingLastPathComponent().deletingLastPathComponent()
    let customModel="custom_conda"
    try Data("fixture".utf8).write(to:envs.appendingPathComponent("lib/python3.12/site-packages/mlx_lm/models/"+customModel+".py"))
    let conda=MLXRuntime.engines(for:[customModel],environment:["CONDA_ENVS_PATH":envs.deletingLastPathComponent().path],userHome:root)
    precondition(conda[customModel]?.path==extra.path)
    let cli=root.appendingPathComponent("sd-cli")
    let imageEnv=["GLIMMER_SD_CLI":cli.path,"GLIMMER_IMAGE_PYTHON":local.path]
    let pass=ImageRuntime.Scan()
    let existing=ImageRuntime.find("sd",env:imageEnv,user:root,scan:pass)?.command
    try Data("#!/bin/sh\nexit 1".utf8).write(to:cli)
    try fm.setAttributes([.posixPermissions:0o755],ofItemAtPath:cli.path)
    precondition(ImageRuntime.find("sd",env:imageEnv,user:root,scan:pass)?.command==existing)
    precondition(ImageRuntime.find("sd",env:imageEnv,user:root,scan:ImageRuntime.Scan())?.command?.path==cli.path)
    precondition(auto(["UV_PROJECT_ENVIRONMENT":".venv"])==tool.path)
    let custom=root.appendingPathComponent("custom/uv/tools")
    let other=try entry(custom.appendingPathComponent("mlx-lm"))
    precondition(auto(["UV_TOOL_DIR":custom.path])==other.path)
    let legacy=root.appendingPathComponent("legacy")
    let olderTool=try entry(legacy.appendingPathComponent("mlx_lm"))
    precondition(auto(["UV_TOOL_DIR":legacy.path])==olderTool.path)
    let pyenv=root.appendingPathComponent("custom python")
    let python=try entry(pyenv.appendingPathComponent("versions/local"))
    let pyPackage=python.deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("lib/python3.12/site-packages/mlx_lm")
    try Data(#"MODEL_REMAPPING: dict[str, str] = {"typed_alias": "llama"}"#.utf8).write(to:pyPackage.appendingPathComponent("utils.py"))
    let typed=MLXRuntime.engines(for:["typed_alias"],environment:["PYENV_ROOT":pyenv.path],userHome:root)
    precondition(typed["typed_alias"]?.path==python.path)
    let pipx=try entry(legacy.appendingPathComponent("pipx/venvs/mlx-lm"))
    precondition(auto(["XDG_DATA_HOME":legacy.path])==pipx.path)
    let named=legacy.appendingPathComponent("venv")
    _=try entry(named)
    precondition(MLXRuntime.projectEnvironment(in:legacy)?.path==named.path)
    precondition(auto(["XDG_DATA_HOME":root.appendingPathComponent("custom").path])==other.path)
    precondition(MLXRuntime.projectEnvironment(in:project)?.path==venv.path)
    precondition(MLXRuntime.projectEnvironment(in:venv)?.path==venv.path)
    let chosen=try resolve(venv.path)
    precondition(chosen.path==local.path)
    let modules=tools.appendingPathComponent("mlx-lm/lib/python3.12/site-packages/mlx_lm/models")
    let aliases=modules.deletingLastPathComponent().appendingPathComponent("utils.py")
    try Data(#"MODEL_REMAPPING = {"mistral": "llama", "unavailable": "missing"}"#.utf8).write(to:aliases)
    let mapped=MLXRuntime.engines(for:["mistral","unavailable"],environment:[:],userHome:root)
    precondition(mapped.count==1 && mapped["mistral"]?.path==tool.path)
    let newer=venv.appendingPathComponent("lib/python3.12/site-packages/mlx_lm/models")
    try Data("""
        MODEL_REMAPPING = {"qwen3_5_moe":"qwen3_5"}
        MODEL_ARCHITECTURE_REMAPPING = {("bailing_hybrid", "BailingMoeV3ForCausalLM"): "bailing_moe_v3"}
        def lookup_name(name): return name.lower().replace("-", "_")
        """.utf8).write(to:newer.appendingPathComponent("__init__.py"))
    for module in ["qwen3_5","bailing_moe_v3"] {
        try Data("fixture".utf8).write(to:newer.appendingPathComponent(module+".py"))
    }
    try put("config.json",#"{"model_type":"Qwen3-5-MoE"}"#)
    let moe=try resolve(venv.path)
    precondition(moe.path==local.path)
    try put("config.json",#"{"model_type":"bailing_hybrid","architectures":["BailingMoeV3ForCausalLM"]}"#)
    let ling=try resolve(venv.path)
    precondition(ling.path==local.path)
    let lingArchitecture=Catalog.files([folder.path],defaults:false)[0].mlxArchitecture!
    try put("config.json",#"{"model_type":"bailing_hybrid","architectures":"OtherForCausalLM"}"#)
    try rejects("架构")
    let otherArchitecture=Catalog.files([folder.path],defaults:false)[0].mlxArchitecture!
    let sameType=MLXRuntime.engines(for:[lingArchitecture,otherArchitecture],preferredEnvironment:venv.path,environment:[:],userHome:root)
    precondition(sameType.count==1 && sameType[lingArchitecture]?.path==local.path)
    // A copied launcher uses its interpreter's environment, not arbitrary sibling packages.
    let wrapper=try entry(root.appendingPathComponent("copied"))
    let command=other.deletingLastPathComponent().appendingPathComponent("python")
    try fm.createSymbolicLink(at:command,withDestinationURL:URL(fileURLWithPath:"/bin/sh"))
    try Data("#!\(command.path)\n".utf8).write(to:wrapper)
    try fm.setAttributes([.posixPermissions:0o755],ofItemAtPath:wrapper.path)
    for (base,name) in [(other,"from_interpreter"),(wrapper,"stale_sibling")] {
        let source=base.deletingLastPathComponent().deletingLastPathComponent()
        try Data("fixture".utf8).write(to:source.appendingPathComponent("lib/python3.12/site-packages/mlx_lm/models/\(name).py"))
    }
    let copied=MLXRuntime.engines(for:["from_interpreter","stale_sibling"],
                                  environment:["UV_TOOL_BIN_DIR":wrapper.deletingLastPathComponent().path],userHome:root)
    precondition(copied.count==1 && copied["from_interpreter"]?.path==wrapper.path)
    try put("config.json",#"{"model_type":"fixture_moe"}"#)
    try rejects("架构")
    try Data("fixture".utf8).write(to:modules.appendingPathComponent("fixture_moe.py"))
    let fallback=try resolve(venv.path)
    precondition(fallback.path==tool.path)
    let matches=MLXRuntime.engines(for:["llama","fixture_moe","unsupported"],preferredEnvironment:venv.path,environment:[:],userHome:root)
    precondition(matches.count==2 && matches["llama"]?.path==local.path && matches["fixture_moe"]?.path==tool.path)
    let wrapped=local.deletingLastPathComponent().appendingPathComponent("python3")
    try Data("#!/bin/sh\n'''exec' \"\(wrapped.path)\" \"$0\" \"$@\"\n' '''\n".utf8).write(to:local)
    precondition(auto(["VIRTUAL_ENV":venv.path])==tool.path)
    try fm.createSymbolicLink(at:wrapped,withDestinationURL:URL(fileURLWithPath:"/bin/sh"))
    precondition(auto(["VIRTUAL_ENV":venv.path])==local.path)
    try put("config.json",#"{"model_type":"../fixture_moe"}"#)
    try rejects("配置")
    try put("config.json",#"{"model_type":"llama"}"#)
    try Data("#!/missing/old-env/bin/python3\n".utf8).write(to:local)
    precondition(auto(["VIRTUAL_ENV":venv.path])==tool.path)
    try fm.removeItem(at:local)
    precondition(auto(["VIRTUAL_ENV":venv.path])==tool.path)
    let recovered=try resolve(venv.path)
    precondition(recovered.path==tool.path)
    print("uv tool, XDG paths, project .venv, explicit selection and missing environment OK")
    try put("model.safetensors.index.json",#"{"weight_map":{"a":"model.safetensors","b":"model-2.safetensors"}}"#)
    try rejects("分卷")
    func scan()->[LocalModel]{ Catalog.files([folder.path],defaults:false) }
    precondition(scan().isEmpty)
    let secondSize=try weights("model-2.safetensors",["b"])
    precondition(scan().first?.size==firstSize+secondSize)
    _ = try resolve()
    try put("model.safetensors.index.json",#"{"weight_map":{"b":"model.safetensors","a":"model-2.safetensors"}}"#)
    precondition(scan().isEmpty)
    try fm.removeItem(at:folder.appendingPathComponent("model.safetensors.index.json"))
    try fm.removeItem(at:folder.appendingPathComponent("model.safetensors"))
    try fm.removeItem(at:folder.appendingPathComponent("model-2.safetensors"))
    try put("model.safetensors","version https://git-lfs.github.com/spec/v1")
    precondition(scan().isEmpty)
    try weights("model.safetensors",["a"])
    let weightURL=folder.appendingPathComponent("model.safetensors")
    try Data(contentsOf:weightURL).dropLast().write(to:weightURL)
    precondition(scan().isEmpty)
    for dimensions in [[128],[-1],[Int.max,Int.max]] {
        try weights("model.safetensors",["a"],dtype:"F32",shape:dimensions,bytes:4)
        precondition(scan().isEmpty)
    }
    try weights("model.safetensors",["a"],dtype:"F32",shape:[],bytes:4)
    precondition(scan().count==1)
    try weights("model.safetensors",["a"],dtype:"U32",shape:[2,3],bytes:24)
    precondition(scan().count==1)
    try weights("model.safetensors",["a"],dtype:"U8",shape:[3,0],bytes:0)
    precondition(scan().count==1)
    try put("config.json",#"{"model_type":"llama","quantization_config":{"quant_method":"awq","bits":4}}"#)
    try weights("model.safetensors",["l.qweight","l.scales"])
    precondition(scan().first?.badges==["MLX","AWQ_4BIT"])
    _=try resolve()
    try weights("model.safetensors",["l.qweight","l.scales","l.g_idx"])
    precondition(scan().isEmpty)
    try put("config.json",#"{"model_type":"llama"}"#)
    try weights("model.safetensors",["a"])
    try put("hf_quant_config.json",#"{"quant_method":"modelopt","quantization":{"quant_algo":"NVFP4"}}"#)
    precondition(scan().first?.badges==["MLX","NVFP4"])
    try put("hf_quant_config.json",#"{"quant_method":"modelopt","quantization":{"quant_algo":"unsupported"}}"#)
    precondition(scan().isEmpty)
    try fm.removeItem(at:folder.appendingPathComponent("hf_quant_config.json"))
    try fm.removeItem(at:weightURL)
    try put("adapter.safetensors")
    precondition(scan().isEmpty)
    try weights("model-00001-of-00002.safetensors",["a"])
    precondition(scan().isEmpty)
    try put("model.safetensors.index.json",#"{"weight_map":{"a":"model-00001-of-00002.safetensors"}}"#)
    precondition(scan().isEmpty)
    try rejects("分卷")
    try fm.removeItem(at:folder.appendingPathComponent("model.safetensors.index.json"))
    try weights("model-00002-of-00002.safetensors",["b"])
    precondition(scan().first?.size==firstSize+secondSize)
    try put("config.json",#"{"model_type":"llama","text_config":{"quantization":{"bits":5}}}"#)
    precondition(scan().first?.badges==["MLX","5bit"])
    try put("config.json",#"{"model_type":"llama","quantization_config":{"quant_method":"bitsandbytes"}}"#)
    precondition(scan().isEmpty)
    try rejects("量化")
    try put("config.json",#"{"model_type":"llama","architectures":["LlamaForSequenceClassification"]}"#)
    precondition(scan().isEmpty)
    try rejects("架构")
    try put("config.json",#"{"model_type":"llama"}"#)
    try put("tokenizer.json","")
    precondition(scan().isEmpty)
    try put("tokenizer.json")
    try put("config.json",#"{"model_type":"unknown"}"#)
    try rejects("架构")
    try put("config.json",#"{"model_type":"llama","model_file":"custom.py"}"#)
    try rejects("架构")
    try put("config.json",#"{"model_type":"llama","model_file":["custom.py"]}"#)
    try rejects("架构")
    try put("tokenizer.json","")
    try rejects("分词器")
    try put("config.json","")
    try rejects("配置")
    print("MLX discovery, per-model environment matching, unsupported architecture, custom code and missing files OK")
    let manifest=folder.appendingPathComponent("manifests/registry.ollama.ai/library/q/latest")
    try fm.createDirectory(at:manifest.deletingLastPathComponent(),withIntermediateDirectories:true)
    let digest=String(repeating:"a",count:64)
    let layer:Object=["mediaType":"application/vnd.ollama.image.tensor","size":8,"digest":"sha256:"+digest]
    try JSONSerialization.data(withJSONObject:["layers":[layer]]).write(to:manifest)
    precondition(scan().isEmpty)
    try fm.createDirectory(at:folder.appendingPathComponent("blobs"),withIntermediateDirectories:true)
    try put("blobs/sha256-"+digest,"tensor01")
    try put("local-00001-of-00002.gguf","GGUFfirst")
    let vectorManifest=folder.appendingPathComponent("manifests/registry.ollama.ai/library/embeddinggemma/latest")
    try fm.createDirectory(at:vectorManifest.deletingLastPathComponent(),withIntermediateDirectories:true)
    try fm.copyItem(at:manifest,to:vectorManifest)
    precondition(scan().count==1 && scan().first?.manifestDigest==Catalog.manifestDigest(manifest))
    let cached=scan().first!
    precondition(cached.verifiedRepository() != nil)
    let absent:Object=["mediaType":"application/vnd.ollama.image.json","size":12,
                       "digest":"sha256:"+String(repeating:"b",count:64)]
    try JSONSerialization.data(withJSONObject:["layers":[layer,absent]]).write(to:manifest)
    precondition(scan().isEmpty)
    try JSONSerialization.data(withJSONObject:["layers":[layer]]).write(to:manifest)
    try put("blobs/sha256-"+digest,"GGUF")
    precondition(cached.verifiedRepository()==nil)
    try put("blobs/sha256-"+digest,"tensor01")
    let alias=root.appendingPathComponent("gguf")
    try fm.createSymbolicLink(at:alias,withDestinationURL:folder)
    let mixed=Catalog.files([folder.path,alias.path],defaults:false)
    precondition(mixed.count==1 && mixed.first?.backend == .ollama)
    print("Mixed Ollama and GGUF folders, missing weights, digest, shard sizes and aliases OK")
}
try checkMLXCatalog()

do {
    let fixture=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Tests/model-search.json"))) as! Object
    let rules=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Resources/ModelRules.json"))) as! Object
    let precisions=Set((rules["ggufTypes"] as! [Any]).compactMap{$0 as? String}+(fixture["extraPrecisions"] as! [String]))
    for stem in fixture["families"] as! [String] {
        let title=LocalModel(backend:.studio,name:stem).title
        for tag in precisions {
            for name in [stem+"-"+tag,stem+"@"+tag.lowercased(),stem+" ["+tag+"]"] {
                let row=ModelListItem(LocalModel(backend:.studio,name:name))
                precondition(row.title==title && row.features=="LM STUDIO · "+tag && row.model.name==name,name)
            }
        }
    }
    let entries=(fixture["names"] as! [String]).enumerated().map { i,name in
        ModelListItem(LocalModel(backend:i==0 ? .strata:.gguf,name:name,
                                 capabilities:i==1 ? ["文本","视觉","工具"]:["文本"]))
    }
    for row in fixture["queries"] as! [[Any]] {
        let query=row[0] as! String
        let matches=ModelListItem.results(entries,query:query,selectedID:nil)
        precondition(matches.map(\.id)==(row[1] as! [Int]).map{entries[$0].id},query)
    }
    let pinned=ModelListItem.results(entries,query:"Qwen4 4BIT",selectedID:entries[1].id)
    precondition(pinned.map(\.id)==[entries[1].id,entries[0].id])
    let named=(fixture["aliases"] as! [String]).map {
        ModelListItem(LocalModel(backend:.compatible,name:"qwen3-8b-"+$0,modelName:"Qwen3 8B"))
    }
    for row in fixture["aliasQueries"] as! [[Any]] {
        let query=row[0] as! String
        precondition(ModelListItem.results(named,query:query,selectedID:nil).map(\.id)==(row[1] as! [Int]).map{named[$0].id},query)
    }
    let negative=["Uncensored/Orbit-7B","Orbit-未去审查版","Orbit-7B-AbliteratedPlus","Orbit-NVFP4x-DFlash20"]
    let mixed=entries+negative.map{ModelListItem(LocalModel(backend:.gguf,name:$0))}
    for term in ["uncensored","去审查","abliterated"] {
        precondition(ModelListItem.results(mixed,query:term,selectedID:nil).map(\.id)==[entries[0].id],term)
    }
    for term in ["DFlash2","NVFP4"] {
        precondition(ModelListItem.results(mixed,query:term,selectedID:nil).isEmpty,term)
    }
    for name in negative {
        precondition(ModelListItem.results(mixed,query:name,selectedID:nil).first?.model.name==name,name)
    }
}

do {
    let models=Catalog.serviceModels(.compatible,["models":["PolyStrata","ProjectMaya","Basalt-Ada","InferSSD"].enumerated().map {
        ["id":"opaque","servicePort":30000+$0.offset,"owned_by":$0.element,"display_name":"glm-5.3-flash"] as Object
    }])
    let entries=models.map(ModelListItem.init)
    for (i,query) in ["poly strata","Project Maya","BasaltAda","infer_ssd"].enumerated() {
        let result=ModelListItem.results(entries,query:query,selectedID:nil)
        precondition(result.count==1 && result[0].title=="GLM-5.3-Flash")
        let item=result[0].model
        precondition(item.apiEngine==nil && item.servicePort==30000+i && item.name=="opaque")
    }
}
