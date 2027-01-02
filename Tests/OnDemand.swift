import Foundation
import AppKit

// Exercise the real relay with disposable engines. DEBUG confines both listeners to loopback.
@main struct OnDemandTests {
    static func imageNames(_ prefs:UserDefaults) throws {
        let text=LocalModel(backend:.gguf,name:"sd-test")
        let sd=LocalModel(backend:.image,name:text.name,path:"/models/sd-test.safetensors",modelFormat:"SD.CPP")
        let h3=LocalModel(backend:.image,name:ImageCatalog.h3ID,modelName:"MiniMax H3-Image",modelFormat:"MLX")
        let qwen=LocalModel(backend:.image,name:"Qwen-Image-2.1-Turbo-8bit",
                            path:"/models/models--owner--Qwen-Image-2.1-Turbo-8bit/snapshots/abc",modelFormat:"MFLUX")
        let other=LocalModel(backend:.image,name:"Qwen-Image-2.1-Turbo-4bit",modelFormat:"MFLUX")
        func routing(_ extra:[LocalModel]=[])->LocalRouting {
            LocalRouting(current:text,models:[text,sd,h3,qwen]+extra,preferences:prefs,
                         prepare:{_,_,_ in nil},record:{_,_ in})
        }
        let catalog=routing()
        func image(_ name:String,_ choice:LocalRouting)->LocalModel? {
            try? choice.target(name,route:ImageOptions.generate,body:[:])
        }
        let picked=try catalog.target(text.name,route:"/v1/chat/completions",body:[:])
        precondition(picked.id==text.id && image(text.name,catalog)?.id==sd.id)
        precondition(image("SD_test.safetensors",catalog)?.id==sd.id && image(sd.path,catalog)==nil)
        precondition(image(h3.title,catalog)?.id==h3.id && image("minimax-h3-image",catalog)?.id==h3.id)
        precondition(image("Qwen Image 2.1 Turbo",catalog)?.id==qwen.id)
        precondition(image("owner/"+qwen.name,catalog)?.id==qwen.id && image("wrong/"+qwen.name,catalog)==nil)
        precondition(image("Qwen Image 21 Turbo",catalog)==nil)
        let both=routing([other])
        precondition(image(qwen.title,both)==nil && image(qwen.name,both)?.id==qwen.id)
        print("Image titles, file names, repository IDs, overlapping text IDs and ambiguous quantizations OK")
    }

    static func adaptiveRouting(_ prefs:UserDefaults)throws {
        let data=try Data(contentsOf:URL(fileURLWithPath:"Tests/one-routing.json"))
        for row in try JSONSerialization.jsonObject(with:data) as! [Object] {
            let base=LocalModel(backend:.ollama,name:"base",size:100,maxContext:row["baseLimit"] as? Int ?? 8192,
                capabilities:row["tools"] as? Bool==true ? ["文本","工具","思考"]:["文本"])
            let light=LocalModel(backend:.ollama,name:"light",size:row["lightSize"] as? Int64 ?? 50,maxContext:4096)
            let fast=LocalModel(backend:.ollama,name:"fast",size:120,maxContext:32768,
                                capabilities:row["fastTools"] as? Bool==true ? ["文本","工具"]:["文本"])
            var models=[base,light,fast]
            if let levels=row["levels"] as? [[String]] {
                for i in models.indices {models[i].reasoningLevels=levels[i]}
            }
            prefs.set(row["saved"],forKey:base.contextKey)
            defer {prefs.removeObject(forKey:base.contextKey)}
            let rates=row["speeds"] as? [Double]
            let photo=LocalModel(backend:.image,name:"photo",capabilities:["文生图"])
            let media=row["afterMedia"] as? Bool==true
            let recent=prefs.stringArray(forKey:"recentEngines")
            if media {prefs.set([photo.id,base.id],forKey:"recentEngines")}
            defer {if media {prefs.set(recent,forKey:"recentEngines")}}
            let routing=LocalRouting(current:media ? photo:models[0],models:media ? [models[1],models[2],models[0],photo]:models,preferences:prefs,
                isReady:row["ready"] as? Bool==true,actualContext:row["actual"] as? Int,
                lowMemory:{row["low"] as? Bool==true},speed:{rates?[models.firstIndex(of:$0)!]},
                prepare:{_,_,_ in nil},record:{_,_ in})
            let id=row["model"] as? String ?? LANAccess.alias
            let content=String(repeating:"字",count:row["chars"] as? Int ?? 1)
            var body:Object=["model":id,"messages":[["role":"user","content":content]]]
            body.merge(row["body"] as? Object ?? [:]){_,new in new}
            if let count=row["toolChars"] as? Int {
                body["input"]=[["type":"custom_tool_call","name":"read","call_id":"a","input":String(repeating:"字",count:count)],
                               ["type":"custom_tool_call_output","call_id":"a","output":"ok"],["role":"user","content":"next"]]
            }
            let excluded=models.first{$0.name==row["exclude"] as? String}?.id
            do {
                let target=try routing.target(id,route:row["route"] as? String ?? "/v1/chat/completions",body:body,excluding:excluded)
                precondition(target.name==row["pick"] as? String,"\(row["case"]!): \(target.name)")
            } catch let error as Rejection {
                precondition(row["pick"] is NSNull || row["error"] as? Int==error.rawValue,"\(row["case"]!): \(error)")
            }
        }
    }

    static func imageTools(_ prefs:UserDefaults)throws {
        let chat=LocalModel(backend:.gguf,name:"Brush")
        let paint=LocalModel(backend:.image,name:chat.name,path:"paint",capabilities:["文生图","图像编辑"])
        let photo=LocalModel(backend:.image,name:"Brush Image",path:"photo",capabilities:["文生图"])
        let edit=LocalModel(backend:.image,name:"Edit",capabilities:["图像编辑"])
        let video=LocalModel(backend:.image,name:"Movie",capabilities:["文生视频"],imagePipeline:"ltx-mlx")
        let folders=["Qwen-Image-Turbo (1)","owner/Qwen-Image [8bit]","[8bit] Qwen-Image"].map{
            LocalModel(backend:.image,name:$0,path:$0,capabilities:["文生图"])
        }
        let models=[chat,paint,photo,edit,video]+folders+["/private/a","__proto__","{env:SECRET}",
            "C:/private/model (1)","model [8bit] {env:SECRET}","x({file:private})","ip:secret@host (1)"].map{
            LocalModel(backend:.image,name:$0,capabilities:["文生图"])
        }
        for current in [paint,photo] {
            let routing=LocalRouting(current:current,models:models,preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
            var ids=Set<String>()
            let rows=routing.listing([LANAccess.alias]+routing.choices.map(\.name).filter{ids.insert($0).inserted},local:true)
            let config=OpenCodeDiscovery.config(port:11434,models:rows)
            let provider=(config["providers"] as! [String:Object])["glimmer-mac"]!
            let entries=provider["models"] as! [String:Object]
            precondition(entries.count==3+folders.count && entries[chat.name]==nil && entries["Glimmer One Image"]?["body"]==nil)
            for (key,item) in [("Brush Image 2",paint),("Brush Image",photo)]+folders.map({($0.name,$0)}) {
                let entry=entries[key]!,hint=entry["body"] as! Object
                precondition(entry["modelID"] as? String==LANAccess.alias && hint["image_model"] as? String==item.name)
                let inputs=(entry["capabilities"] as? Object)?["input"] as? [String]
                precondition(inputs==(item.id==paint.id ? ["text","image"]:["text"]))
                let target=try routing.target(LANAccess.alias,route:ImageOptions.generate,body:hint)
                precondition(target.id==item.id)
            }
        }
    }
    static func modalities(_ prefs:UserDefaults)throws {
        try adaptiveRouting(prefs)
        let one=LANAccess.alias,chat="/v1/chat/completions"
        let text=LocalModel(backend:.ollama,name:"text",capabilities:["text","tools"])
        let vision=LocalModel(backend:.ollama,name:"vision",capabilities:["vision"])
        let editor=LocalModel(backend:.image,name:"edit",capabilities:["图像编辑"],imagePipeline:"qwen21")
        let h3=LocalModel(backend:.image,name:ImageCatalog.h3ID,capabilities:["文生图"],modelFormat:"MLX")
        let both=LocalModel(backend:.image,name:text.name,capabilities:["文生图","图像编辑","图生图"])
        func routing(_ models:[LocalModel])->LocalRouting {
            LocalRouting(current:models[0],models:models,preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
        }
        do {
            var thinker=LocalModel(backend:.gguf,name:"reasoner",maxContext:32768,capabilities:["文本","思考"])
            precondition(thinker.effortOptions.isEmpty)
            thinker.reasoningLevels=["high","none","high","low","unknown"]
            precondition(thinker.effortOptions==["low","high"])
            prefs.set("high",forKey:thinker.effortKey)
            defer {prefs.removeObject(forKey:thinker.effortKey)}
            let effort=thinker.reasoningPolicy(prefs)
            precondition(effort.choice=="high" && text.reasoningPolicy(prefs).choice=="auto")
            var worker=text
            worker.reasoningLevels=[]
            var toolBody:Object=["model":one,"messages":[["role":"user","content":"Hi"]],"tool_choice":"required","max_tokens":32,
                "reasoning_effort":"low","thinking_budget":8,
                "chat_template_kwargs":["reasoning_effort":"low","enable_thinking":true,"other":1] as Object]
            let toolTarget=try routing([thinker,worker]).target(one,route:chat,body:toolBody)
            precondition(toolTarget.id==worker.id)
            let unsupported=toolTarget.reasoningPolicy(prefs)
            precondition(unsupported.apply(to:&toolBody,route:chat,one:true)==nil)
            precondition(toolBody.count==5 && toolBody["tool_choice"] as? String=="required" && toolBody["max_tokens"] as? Int==32)
            precondition(toolBody["chat_template_kwargs"] as? [String:Int]==["other":1])
            let requests:[(String,Object)]=[("/v1/responses",["reasoning":["effort":"low"]]),("/api/chat",["think":"low"]),
                ("/api/generate",["think":true]),(chat,["reasoning_effort":"low","enable_thinking":true,
                    "thinking":["type":"enabled"],"chat_template_kwargs":["reasoning_effort":"low"]])]
            for (route,fields) in requests {
                var input=fields
                unsupported.apply(to:&input,route:route)
                precondition(NSDictionary(dictionary:input).isEqual(to:fields))
                text.reasoningPolicy(prefs).apply(to:&input,route:route,one:true)
                precondition(NSDictionary(dictionary:input).isEqual(to:fields))
                unsupported.apply(to:&input,route:route,one:true)
                precondition(input.isEmpty)
            }
            let original=prefs.string(forKey:"reasoningEffort")
            defer {prefs.set(original,forKey:"reasoningEffort")}
            prefs.set("high",forKey:"reasoningEffort")
            let r=routing([text,thinker])
            var body:Object=["model":one,"messages":[["role":"user","content":"Hi"]]]
            let target=try r.target(one,route:chat,body:body)
            precondition(target.id==text.id) // Saved defaults do not influence One's routing.
            body["reasoning_effort"]="high"
            let requested=try r.target(one,route:chat,body:body)
            precondition(requested.id==thinker.id)
            body["reasoning_effort"]=nil
            body["think"]=false
            let plain=try r.target(one,route:chat,body:body)
            precondition(plain.id==text.id)
            effort.apply(to:&body,route:chat)
            precondition(body["reasoning_effort"] as? String=="high" && body["think"] as? Bool==true)
            var override:Object=["reasoning_effort":"low","enable_thinking":false,"thinking_budget":32,
                                 "reasoning":["enabled":false],"chat_template_kwargs":["reasoning_effort":"off"]]
            effort.apply(to:&override,route:chat)
            precondition(override["reasoning_effort"] as? String=="low" && override["enable_thinking"] as? Bool==true)
            precondition(override["thinking_budget"] as? Int==32 && (override["reasoning"] as? Object)?["enabled"] as? Bool==true)
            precondition((override["chat_template_kwargs"] as? Object)?["reasoning_effort"] as? String=="low")
            var binary=thinker
            binary.reasoningLevels=["none","on"]
            precondition(binary.reasoningPolicy(prefs).choice=="auto")
            precondition(binary.effortOptions.isEmpty)
            var switchRequest:Object=["think":false]
            binary.reasoningPolicy(prefs).apply(to:&switchRequest,route:"/api/generate")
            precondition(switchRequest["think"] as? Bool==true)
            var openRequest:Object=["reasoning_effort":"none","chat_template_kwargs":["enable_thinking":false]]
            binary.reasoningPolicy(prefs).apply(to:&openRequest,route:chat)
            precondition((openRequest["chat_template_kwargs"] as? Object)?["enable_thinking"] as? Bool==true)
            precondition(openRequest["reasoning_effort"]==nil)
            binary.reasoningLevels=["none","high"]
            precondition(binary.effortOptions.isEmpty && binary.reasoningPolicy(prefs).choice=="high")
            binary.reasoningLevels=[]
            precondition(!binary.reasoningPolicy(prefs).enabled)
            var mlx=LocalModel(backend:.mlx,name:"MLX",reasoningLevels:["low","high"],defaultReasoningLevel:"low")
            var mlxRequest=Object()
            mlx.reasoningPolicy(prefs).apply(to:&mlxRequest,route:chat)
            precondition((mlxRequest["chat_template_kwargs"] as? Object)?["reasoning_effort"] as? String=="low")
            mlx.defaultReasoningLevel="none"
            precondition(mlx.reasoningPolicy(prefs).choice=="high")
            var template:Object=["chat_template_kwargs":["enable_thinking":false]]
            effort.apply(to:&template,route:chat)
            precondition(template["reasoning_effort"] as? String=="high" && (template["chat_template_kwargs"] as? Object)?["enable_thinking"] as? Bool==true)
            var native=Object()
            effort.apply(to:&native,route:"/api/chat")
            precondition(native["think"] as? String=="high")
            prefs.set("low",forKey:thinker.effortKey)
            var response:Object=["reasoning":["summary":"auto"]]
            thinker.reasoningPolicy(prefs).apply(to:&response,route:"/v1/responses")
            precondition(response["reasoning"] as? [String:String]==["effort":"low","summary":"auto"])
            let books=routing([text,thinker,editor]).listing([text.name,thinker.name,editor.name,one],local:true)
            precondition((books[0]["capabilities"] as? Object)?["pdf_text"] as? Bool==true)
            precondition((books[2]["capabilities"] as? Object)?["pdf_text"]==nil)
            let rows=OpenCodeDiscovery.rows(books)
            precondition(rows.count==3 && rows[1]["context_length"] as? Int==32768)
            precondition(rows[1]["supported_parameters"] as? [String]==["reasoning"])
            precondition(books[1]["reasoning_levels"] as? [String]==["low","high"] && books[1]["reasoning_effort"] as? String=="low")
            precondition(books[2]["image_parameters"] != nil && books[2]["context_length"]==nil)
            prefs.set(16.0,forKey:thinker.contextKey)
            defer {prefs.removeObject(forKey:thinker.contextKey)}
            let ids=[one,thinker.name,text.name]
            let saved=routing([thinker,text,editor]).listing(ids,local:true)
            precondition(saved[1]["max_context"] as? Int==32768 && saved[1]["context_length"] as? Int==16384)
            precondition(saved[0]["context_length"] as? Int==16384 && saved[0]["reasoning_effort"] as? String=="low")
            precondition(saved[0]["reasoning_levels"] as? [String]==["low","high"])
            for item in OpenCodeDiscovery.rows(saved).prefix(2) {
                precondition((item["reasoning"] as? [String:[String]])?["supported_efforts"]==["low","high"])
            }
            let shared=routing([thinker,text]).listing([one])[0]
            precondition(shared["reasoning_levels"] as? [String]==["low","high"] && shared["reasoning_effort"]==nil)
            let live=LocalRouting(current:thinker,models:[thinker,text],preferences:prefs,isReady:true,actualContext:8192,
                                  prepare:{_,_,_ in nil},record:{_,_ in})
            let running=OpenCodeDiscovery.rows(live.listing(ids,local:true))
            precondition(running[0]["context_length"] as? Int==8192 && running[1]["context_length"] as? Int==8192)
            let unknown=LocalModel(backend:.compatible,name:"unknown")
            precondition(routing([thinker,unknown]).listing([one],local:true)[0]["context_length"]==nil)
            precondition(live.listing([one])[0]["context_length"]==nil)
            var second=LocalModel(backend:.gguf,name:"second",reasoningLevels:["medium","high","xhigh"])
            let mixed=routing([thinker,second]).listing([one,thinker.name,second.name],local:true)
            precondition(mixed.compactMap{$0["reasoning_levels"] as? [String]}==[["high"],["low","high"],["medium","high","xhigh"]])
            precondition(mixed[0]["reasoning_effort"]==nil)
            precondition(routing([second,thinker]).listing([one])[0]["reasoning_levels"] as? [String]==["high"])
            second.reasoningLevels=["low","high"]
            for selected in [editor,text] {
                let rows=routing([selected,second,thinker]).listing([one,second.name,thinker.name],local:true)
                precondition(rows[0]["reasoning_levels"] as? [String]==["low","high"])
                precondition(rows[0]["reasoning_effort"]==nil)
                precondition(rows[1]["reasoning_effort"] as? String=="high" && rows[2]["reasoning_effort"] as? String=="low")
            }
            precondition(routing([thinker,second]).listing([one],local:true)[0]["reasoning_effort"] as? String=="low")
            prefs.set("low",forKey:second.effortKey)
            precondition(routing([editor,second,thinker]).listing([one],local:true)[0]["reasoning_effort"] as? String=="low")
            prefs.removeObject(forKey:second.effortKey)
            second.reasoningLevels=["medium","xhigh"]
            let disjoint=routing([thinker,second]).listing([one],local:true)
            precondition(disjoint[0]["reasoning_effort"]==nil)
            precondition((OpenCodeDiscovery.rows(disjoint)[0]["reasoning"] as? Object)?["supported_efforts"] as? [String]==[])
            second.reasoningLevels=["none","on"]
            precondition(routing([thinker,second]).listing([one])[0]["reasoning_levels"]==nil)
            let legacy=LocalModel(backend:.strata,name:"Qwen4-35B",capabilities:["文本"])
            let old=routing([legacy,thinker])
            precondition(old.listing([one])[0]["reasoning_levels"]==nil)
            let legacyRequest=try old.target(one,route:chat,body:["think":true,"messages":[["role":"user","content":"Hello"]]])
            precondition(legacyRequest.id==legacy.id)
            precondition((rows[2]["architecture"] as? Object)?["input_modalities"] as? [String]==["text","file"])
        }
        let fixtures=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Tests/model-capabilities.json"))) as! [String:[[Any]]]
        let shared=routing(fixtures["models"]!.map {row in
            var item=LocalModel(backend:.external,name:row[0] as! String)
            item.readMetadata(row[1] as! Object)
            precondition((item.capabilities ?? [])==row[2] as! [String],item.name)
            return item
        })
        for row in fixtures["requests"]! {
            let body=row[1] as! Object
            let item=try shared.target(body["model"] as? String ?? one,route:row[0] as! String,body:body)
            precondition(item.name==row[2] as! String,"\(body) → \(item.name)")
        }
        let twin=LocalModel(backend:.gguf,name:"same",path:"a")
        let other=LocalModel(backend:.gguf,name:"same",path:"b")
        let fallback=LocalModel(backend:.ollama,name:"same:latest")
        let conflict=routing([text,twin,other,fallback])
        precondition((try? conflict.target("same",route:chat,body:[:]))==nil)
        let chosen=try routing([twin,other,fallback]).target("same",route:chat,body:[:])
        let tagged=try conflict.target("same:latest",route:chat,body:[:])
        let shorthand=try routing([text,fallback]).target("same",route:chat,body:[:])
        precondition(chosen.id==twin.id && tagged.id==fallback.id && shorthand.id==fallback.id)
        precondition((try? routing([twin,other]).target(one,route:chat,body:["text_model":twin.name]))==nil)
        let native=LocalModel(backend:.ollama,name:"same",capabilities:["文本","视觉","工具"])
        let nativeRouting=routing([twin,native,text])
        precondition(nativeRouting.nativeChoices.map(\.name)==["same","text"])
        precondition((try? nativeRouting.target("same",route:chat,body:[:]))?.id==twin.id)
        precondition((try? nativeRouting.target(one,route:chat,body:["text_model":"same"]))==nil)
        precondition((try? nativeRouting.target("same",route:"/api/chat",body:[:]))?.id==native.id)
        precondition((try? nativeRouting.target("same:latest",route:"/api/show",body:[:]))?.id==native.id)
        precondition((try? nativeRouting.target(one,route:"/api/generate",body:["images":["AA=="]]))?.id==native.id)
        let second=LocalModel(backend:.external,name:"same")
        let duplicates=routing([twin,native,second,text])
        precondition((try? duplicates.target("same",route:"/api/chat",body:[:]))==nil)
        precondition((try? routing([native,second,text]).target("same",route:"/api/chat",body:[:]))?.id==native.id)
        for (name,id,valid) in [("qwen:4bit","qwen:4bit:latest",false),("qwen:latest","qwen:latest:latest",false),
                                ("registry:123/library/qwen:latest","registry:123/library/qwen",true),("qwen","qwen:latest",true)] {
            let item=LocalModel(backend:.ollama,name:name)
            for route in ["/api/chat",chat] {
                precondition(((try? routing([item]).target(id,route:route,body:[:]))?.id==item.id)==valid)
            }
        }
        let selectedTwin=routing([twin,other]).listing(["same"],local:true).first!
        let variantInfo=(selectedTwin["variants"] as! [Object])[0]
        precondition(variantInfo["requires_selection"] as? Bool==true && variantInfo["selector"]==nil)
        let catalog=routing([text,vision,editor,h3,both])
        let explicit=try catalog.target(one,route:chat,body:["text_model":text.name])
        precondition(explicit.id==text.id)
        precondition((try? catalog.target(one,route:chat,body:["text_model":editor.name]))==nil)
        precondition((try? catalog.target(one,route:ImageOptions.generate,body:["text_model":text.name]))==nil)
        let rows=catalog.listing([one,text.name,vision.name,editor.name,h3.name])
        let mixed=["text","image"]
        for (i,row) in rows.enumerated() {
            let input=i==4 ? ["text"]:mixed
            let output=i<2 ? mixed:i==2 ? ["text"]:["image"]
            let caps=row["capabilities"] as! Object,arch=row["architecture"] as! [String:[String]]
            precondition(row["input_modalities"] as? [String]==input && row["output_modalities"] as? [String]==output)
            precondition(arch["input_modalities"]==input && arch["output_modalities"]==output)
            precondition(caps["input"] as? [String]==input && caps["output"] as? [String]==output)
            precondition(caps["tools"] as? Bool==(i<2) && row["supported_parameters"] as? [String]==(i<2 ? ["tools"]:[]))
            precondition(caps["image_generation"] as? Bool==(i<2 || i==4) && caps["image_edit"] as? Bool==(i<2 || i==3))
        }
        precondition(catalog.listing(["missing"]).isEmpty)
        precondition(catalog.listing([text.name]).first?["output_modalities"] as? [String]==mixed)
        let config=OpenCodeDiscovery.config(port:11434,models:rows)
        let provider=(config["providers"] as? Object)?["glimmer-mac"] as? Object
        let imageProvider=(provider?["models"] as? Object)?["Glimmer One Image"] as? Object
        precondition(imageProvider?["modelID"] as? String==one && imageProvider?["type"] as? String=="image")
        let editCatalog=routing([editor])
        let editOnly=editCatalog.listing([one])[0]
        let editText=editCatalog.agentConnectionText(port:11744)!
        precondition(editText.contains("/images/edits") && !editText.contains("/images/generations") &&
                     !editText.contains("Codex") && !editText.contains("/chat/") && !editText.contains("OpenCode"))
        precondition(editCatalog.agentConnectionText(port:0)==nil)
        let spaced=LocalModel(backend:.compatible,name:"org/Qwen4 35B-A3B:4bit")
        let grouped=routing([spaced,editor])
        let snippet=grouped.agentConnectionText(port:11744)!
        precondition(snippet.contains("Responses") && snippet.contains("不传 text_model"))
        let namedResponse=try grouped.target(spaced.name,route:"/v1/responses",body:["model":spaced.name,"input":"Hi"])
        precondition(namedResponse.id==spaced.id)
        precondition((try? grouped.target(one,route:"/v1/responses",body:["model":one,"text_model":spaced.name,"input":"Hi"]))==nil)
        for field in ["glimmer-mac","Glimmer · Mac","Glimmer One","context_length","group_id","写入并验证配置","保留其他服务","text_model","/v1/opencode.json"] {
            precondition(snippet.contains(field),field)
        }
        precondition(snippet.contains(spaced.name) && snippet.contains(#""edit""#))
        precondition(OpenCodeDiscovery.rows(grouped.listing([spaced.name],local:true)).first?["id"] as? String==spaced.name)
        for unsafe in ["/Users/secret/model.gguf","C:/secret/model.gguf","https://private/token","file:private.gguf",
                       "127.0.0.1:14567","operator:pass@host","../private/model",String(repeating:"a",count:257)] {
            let privateCatalog=routing([editor,LocalModel(backend:.compatible,name:unsafe)])
            let copy=privateCatalog.agentConnectionText(port:11744)!
            precondition(copy.contains("11744/v1/models") && !copy.contains(unsafe) && !copy.contains(#""edit""#))
            if unsafe.count<=256 {
                let exported=privateCatalog.listing([unsafe,one],local:true)
                precondition(exported.first?["id"] as? String==unsafe)
                precondition(OpenCodeDiscovery.rows(exported).compactMap{$0["id"] as? String}==[one])
            }
        }
        let many=(0..<110).map{LocalModel(backend:.compatible,name:"owner/model-123456789-"+String($0))}
        let compact=routing([editor]+many).agentConnectionText(port:11744)!
        precondition(compact.contains("11744/v1/models") && !compact.contains(#""edit""#))
        precondition(editOnly["output_modalities"] as? [String]==["image"] && (editOnly["capabilities"] as? Object)?["image_generation"] as? Bool==false)
        let base="http://127.0.0.1:11744/v1"
        let editInfo=localAgentInfo(baseURL:base,models:[editOnly],routed:true)
        precondition(editInfo["routes"] as? [String:[String:String]]==["image_edit":["path":"/images/edits","selector":"image_model"]])
        let qwen=LocalModel(backend:.ollama,name:"qwen4:35b-a3b-dflash2-nvfp4",maxContext:131072)
        let local=routing([editor,qwen]).listing([editor.name,qwen.name,one],local:true)
        precondition(local[1]["name"] as? String=="Qwen4 35B-A3B" && local[1]["max_context"] as? Int==131072)
        precondition(local[2]["name"] as? String==one && local[2]["max_context"]==nil)
        precondition((local[2]["capabilities"] as? Object)?["chat_vision"] as? Bool==false)
        let standard=LocalModel(backend:.strata,name:"qwen4-35b-a3b-ud-q4_k_xl")
        let variant=LocalModel(backend:.strata,name:"qwen4-35b-a3b-abliterated-ud-q4-k-xl")
        let versions=routing([standard,variant])
        precondition(standard.usageID != variant.usageID)
        for model in [standard,variant] {
            let row=versions.listing([model.name],local:true)[0]
            precondition(row["id"] as? String==model.name && row["name"] as? String=="Qwen4 35B-A3B")
            let info=(row["variants"] as! [Object])[0]
            let features=info["features"] as! [String]
            precondition(info["name"] as? String==model.title && info["output"] as? String=="text")
            precondition(info["selector"] as? String=="text_model" && features.contains("UD-Q4_K_XL"))
            precondition(features.contains("ABLITERATED") == (model.id==variant.id))
            let target=try versions.target(one,route:chat,body:["text_model":model.name])
            precondition(target.id==model.id && target.usageID==model.usageID)
        }
        let privateItem=LocalModel(backend:.compatible,name:"private-item",notes:["token-secret"],servicePort:1234)
        let privateRow=routing([privateItem]).listing([privateItem.name],local:true)[0]
        precondition((privateRow["variants"] as! [Object])[0]["features"] as? [String]==["本机 API"])
        precondition(versions.listing([standard.name])[0]["variants"]==nil)
        for privateName in ["/private/a","file:///private/a","C:\\private\\a","../private/a","~/private/a",
                            "https://private/token","127.0.0.1:14567","operator:pass@host"] {
            var item=qwen
            item.modelName=privateName
            let row=routing([item]).listing([item.name],local:true)[0]
            precondition(row["name"] as? String==item.name && (row["variants"] as! [Object])[0]["name"] as? String==item.name)
        }
        let messages:Object=["messages":[["role":"user","content":[["type":"image_url","image_url":["url":"data:image/png;base64,AA=="]]]]]]
        let requests:[(String,Object)]=[(chat,messages),("/v1/responses",["input":[["content":[["type":"input_image","file_id":"test-image"]]]]]),
                                      ("/api/chat",["messages":[["images":["AA=="]]]]),("/api/generate",["images":["AA=="]])]
        let unknown=LocalModel(backend:.ollama,name:"unreported")
        for (route,body) in requests {
            let pick=try? routing([text,h3]).target(one,route:route,body:body)
            precondition(pick==nil,"生成图片和纯文本模型都不能替代视觉模型")
            let fallback=try routing([text,unknown]).target(one,route:route,body:body)
            precondition(fallback.id==unknown.id)
            let picked=try catalog.target(one,route:route,body:body)
            let named=try catalog.target(text.name,route:route,body:body)
            precondition(picked.id==vision.id && named.id==text.id)
        }
        do {
            let audio=LocalModel(backend:.gguf,name:"audio",capabilities:["text","audio"])
            let reader=LocalModel(backend:.gguf,name:"movie",capabilities:["text","video"])
            let movie=LocalModel(backend:.image,name:"movie",capabilities:["文生视频","图生视频"],imagePipeline:"ltx-mlx")
            let omni=LocalModel(backend:.gguf,name:"omni",capabilities:["文本","视觉","音频","视频","工具"])
            let items=[text,movie,audio,reader],all=routing(items+[omni])
            let sound:Object=["type":"input_audio","input_audio":["data":"AQ==","format":"wav"]]
            let clip:Object=["type":"video_url","video_url":["url":"data:video/mp4;base64,AA=="]]
            func pick(_ parts:[Object],extra:Object=[:],from models:LocalRouting=all)->String? {
                var body=extra
                body["messages"]=[["role":"user","content":parts] as Object]
                return try? models.target(one,route:chat,body:body).id
            }
            precondition(pick([sound])==audio.id && pick([clip])==reader.id && pick([sound,clip])==omni.id)
            precondition(pick([sound],extra:["tools":[["type":"function"]]])==omni.id)
            let legacy=routing([vision,unknown])
            precondition(pick([sound],extra:["text_model":vision.name],from:legacy)==nil)
            precondition(pick([sound],extra:["text_model":unknown.name],from:legacy)==unknown.id)
            let photo:Object=["type":"image_url","image_url":["url":"file"]]
            precondition(pick([photo],extra:["text_model":vision.name],from:legacy)==vision.id)
            precondition(pick([photo,sound],extra:["text_model":vision.name],from:legacy)==nil)
            precondition(pick([sound],extra:["text_model":text.name])==nil && pick([sound,clip],from:routing(items))==nil)
            precondition(pick([["type":"input_audio","input_audio":["data":" "]]])==text.id)
            let body:Object=["input":[["type":"input_video","file_id":"clip"]]]
            precondition((try? all.target(one,route:"/v1/responses",body:body))?.id==reader.id)
            func file(_ type:String)->Object {["type":"file","file":["file_data":"data:"+type+";base64,AQ=="]]}
            let files=routing(items+[vision,omni])
            precondition(pick([file("image/jpeg")],from:files)==vision.id)
            precondition(pick([file("AUDIO/wav")])==audio.id)
            precondition(pick([file("image/png"),file("audio/ogg")])==omni.id)
            precondition(pick([file("video/mp4")],extra:["text_model":text.name])==nil)
            let remote:Object=["type":"file","file":["filename":"x.png","file_url":"https://example.invalid/x.png"]]
            precondition(pick([file("application/pdf"),remote],from:files)==text.id)
            let embedded:Object=["type":"input_file","file_url":"data:video/mp4;base64,AQ=="]
            func response(_ body:Object)->String? {try? all.target(one,route:"/v1/responses",body:body).id}
            precondition(response(["input":[embedded]])==reader.id)
            precondition(response(["prompt":["id":"p","variables":["clip":embedded]] as Object])==reader.id)
            precondition(response(["input":[["type":"function_call_output","call_id":"id","output":[embedded]] as Object]])==omni.id)
            precondition((try? all.target(one,route:ImageOptions.video,body:[:]))?.id==movie.id)
            let info=all.listing([one],local:true)[0],inputs=["text","image","audio","video"]
            precondition(info["input_modalities"] as? [String]==inputs && info["output_modalities"] as? [String]==["text","video"])
            precondition((info["architecture"] as? Object)?["input_modalities"] as? [String]==inputs)
            precondition((info["capabilities"] as? Object)?["input"] as? [String]==inputs)
            precondition(all.listing([one])[0]["input_modalities"] as? [String]==inputs)
        }
        let agent=LocalModel(backend:.gguf,name:"agent",capabilities:["vision","tools"])
        let agentRouting=routing([vision,text,agent])
        let agentBody:Object=["tools":[["type":"function","function":["name":"read"]] as Object]]
        let oneListing=agentRouting.listing([one,vision.name])
        precondition(oneListing[0]["supported_parameters"] as? [String]==["tools"])
        precondition(oneListing[1]["supported_parameters"] as? [String]==[])
        func pick(_ body:Object,_ id:String=one,_ route:String=chat)->String? {
            try? agentRouting.target(id,route:route,body:body).name
        }
        precondition(pick(agentBody)==text.name && pick(agentBody,vision.name)==vision.name)
        let forced:Object=["tool_choice":["type":"function","function":["name":"lookup"]] as Object]
        precondition(pick(forced)==text.name && pick(forced.merging(["text_model":vision.name]){v,_ in v})==vision.name)
        precondition(pick(["tool_choice":"required"])==text.name && pick(["tool_choice":"auto"])==vision.name)
        precondition(pick(["tool_choice":["type":"function","name":"lookup"]],one,"/v1/responses")==text.name)
        precondition(pick(["function_call":["name":"lookup"]])==text.name)
        precondition(pick(["tool_choice":"none","function_call":["name":"lookup"]])==vision.name)
        precondition(pick(["tool_choice":["type":"function","name":" "]])==vision.name)
        precondition(pick(agentBody.merging(messages){v,_ in v})==agent.name)
        precondition(pick(["tools":[]])==vision.name && pick(agentBody.merging(["tool_choice":"none"]){v,_ in v})==vision.name)
        precondition(pick(agentBody,one,"/api/chat")==text.name)
        precondition(pick(["input":[["type":"function_call_output","call_id":"a","output":"ok"]]],one,"/v1/responses")==text.name)
        precondition(pick(["messages":[["role":"tool","content":"ok"]]])==text.name)
        precondition(pick(["functions":[["name":"read"]]])==text.name)
        precondition(pick(["functions":[["name":"read"]],"function_call":"none"])==vision.name)
        precondition(pick(["messages":[["role":"function","name":"read","content":"ok"]]])==text.name)
        precondition(pick(["input":[["type":"function_call","name":"read"]]],one,"/v1/responses")==text.name)
        let reasoning=LocalModel(backend:.ollama,name:"reasoner",capabilities:["text","thinking"])
        let smart=routing([vision,text,reasoning,agent])
        let advertised=smart.listing([one,text.name,reasoning.name],local:true)
        precondition(advertised.map{($0["capabilities"] as? Object)?["reasoning"] as? Bool}==[true,nil,true])
        precondition(advertised.map{($0["capabilities"] as? Object)?["tools"] as? Bool}==[true,true,false])
        precondition((smart.listing([one],local:true)[0]["capabilities"] as? Object)?["reasoning"] as? Bool==true)
        precondition((smart.listing([one])[0]["capabilities"] as? Object)?["reasoning"]==nil)
        func select(_ body:Object,_ name:String=one)->String? {
            try? smart.target(name,route:chat,body:body).name
        }
        precondition(select(["reasoning_effort":"high"])==reasoning.name && select(["think":true])==reasoning.name)
        precondition(select(["reasoning":["effort":"medium"]])==reasoning.name && select(["think":false])==vision.name)
        precondition(select(["reasoning_effort":"none"])==vision.name && select(["think":true],text.name)==text.name)
        precondition(select(messages.merging(["think":true]){v,_ in v})==vision.name)
        precondition(select(agentBody.merging(["think":true]){v,_ in v})==text.name)
        func image(_ body:Object,_ route:String=ImageOptions.generate,_ models:LocalRouting=catalog)->String? {
            try? models.target(one,route:route,body:body).id
        }
        precondition(ImageOptions.oneSize("1360x768")=="1344x768" && ImageOptions.oneSize("auto")==nil)
        precondition(ImageOptions.oneSize("2064x1024")=="2064x1024" && ImageOptions.oneSize("513x512")=="513x512")
        precondition(image(["size":"2048x2048"])==h3.id && image(["steps":8])==both.id)
        precondition(image(["strength":0.6],ImageOptions.edit)==both.id)
        precondition(image(["images":["A","B"]],ImageOptions.edit)==editor.id)
        precondition(image(["image_model":both.name])==both.id && image(["image_model":h3.title])==h3.id)
        precondition(image(["image_model":both.name,"size":"2048x2048"])==nil && image(["image_model":editor.name])==nil)
        let duplicate=LocalModel(backend:.image,name:both.name,path:"other",capabilities:["文生图"])
        precondition(image(["image_model":both.name],ImageOptions.generate,routing([both,duplicate]))==nil)
        precondition((try? catalog.target(h3.name,route:ImageOptions.generate,body:["image_model":both.name]))==nil)
        print("Model capabilities, vision selection, image generation/edit constraints and explicit overrides OK")
    }
    // The same ID on all three endpoints must never route to a different modality.
    static func videoSelection(_ prefs:UserDefaults)throws {
        let name="same",one=LANAccess.alias
        let text=LocalModel(backend:.gguf,name:name)
        let image=LocalModel(backend:.image,name:name,path:"image",capabilities:["文生图","图像编辑"])
        let movie=LocalModel(backend:.image,name:name,path:"movie",capabilities:["文生视频","图生视频"],imagePipeline:"ltx-mlx")
        var canvas=image,film=movie
        canvas.modelName="Canvas"
        film.modelName="Movie"
        for current in [canvas,film] {
            let pair=LocalRouting(current:current,models:[film,canvas],preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
            let row=pair.listing([name],local:true)[0]
            precondition(row["name"] as? String=="Canvas")
            precondition((row["variants"] as! [Object]).compactMap{$0["name"] as? String}==["Canvas","Movie"])
            let route=current.isVideo ? ImageOptions.video:ImageOptions.generate
            let hint=[current.isVideo ? "video_model":"image_model":current.title]
            precondition((try? pair.target(one,route:route,body:hint))?.id==current.id)
            var twin=current
            twin.path="other"
            twin.modelName="Brush"
            let duplicate=LocalRouting(current:current,models:[current,twin],preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
            precondition((try? duplicate.target(one,route:route,body:hint))==nil)
            precondition((try? duplicate.target(name,route:route,body:[:]))?.id==current.id)
            precondition((try? duplicate.target(one,route:route,body:[:]))?.id==current.id)
        }
        let models=[text,image,movie]
        for current in models {
            let catalog=LocalRouting(current:current,models:models,preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
            let listing=catalog.listing([one,name],local:true)
            let info=localAgentInfo(baseURL:"http://127.0.0.1:11744/v1",models:listing,routed:true)
            let routes=info["routes"] as! [String:[String:String]]
            precondition(routes.count==4)
            let connection=catalog.agentConnectionText(port:11744)!
            precondition(routes.values.allSatisfy{connection.contains("11744/v1"+$0["path"]!)})
            let variants=listing[1]["variants"] as! [Object]
            precondition(listing[0]["variants"]==nil && variants.compactMap{$0["output"] as? String}==["text","image","video"])
            precondition(variants.compactMap{$0["selector"] as? String}==["text_model","image_model","video_model"])
            for (kind,target) in [("chat",text),("image_generation",image),("image_edit",image),("video_generation",movie)] {
                // A client should be able to request a specific model using the returned route alone.
                let route=routes[kind]!
                let choice=try catalog.target(info["unified_model"] as? String,route:"/v1"+route["path"]!,
                                              body:[route["selector"]!:name])
                precondition(choice.id==target.id)
            }
            for row in listing {
                precondition(row["output_modalities"] as? [String]==["text","image","video"])
                precondition((row["capabilities"] as? Object)?["video_generation"] as? Bool==true)
            }
            for id in [one,name] {
                for (path,target) in [("/v1/chat/completions",text),(ImageOptions.generate,image),
                                      (ImageOptions.edit,image),(ImageOptions.video,movie)] {
                    let choice=try catalog.target(id,route:path,body:[:])
                    precondition(choice.id==target.id)
                }
            }
        }
        let options=ImageOptions(movie)!
        func valid(_ params:Object)->Bool {
            let body=params.merging(["model":one,"prompt":"dawn"]){v,_ in v}
            return (try? options.payload(body,route:ImageOptions.video,publicID:one,engineID:name)) != nil
        }
        precondition(valid([:]) && valid(["seconds":5,"size":"768x512"]))
        for params:Object in [["seconds":0],["seconds":true],["seconds":2.5],["size":"1024x1024"],["n":2],
                              ["steps":2],["image":"https://example.invalid"],["images":[]],["path":"/tmp/movie.mp4"]] {
            precondition(!valid(params))
        }
        precondition(!ImageResult.mp4(Data("not a video".utf8)))
        let short=LocalModel(backend:.image,name:"short",path:"other",imagePipeline:"ltx-mlx",videoSizes:["512x512"])
        prefs.set(["size":"704x448","seconds":4],forKey:"imageOptions."+short.usageID)
        defer{prefs.removeObject(forKey:"imageOptions."+short.usageID)}
        let narrowed=ImageOptions(short,preferences:prefs)!
        precondition(narrowed.defaultSize=="512x512" && narrowed.seconds==4)
        let routing=LocalRouting(current:short,models:[short,movie],preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
        let target=try routing.target(one,route:ImageOptions.video,body:["size":"576x1024"])
        precondition(target.id==movie.id)
        precondition((try? routing.target(one,route:ImageOptions.video,body:["size":"576x1024","video_model":short.name]))==nil)
        let bad:Object=["size":"704x448","model":one,"prompt":"dawn"]
        precondition((try? narrowed.payload(bad,route:ImageOptions.video,publicID:one,engineID:short.name))==nil)
        precondition(ImageCatalog.videoSizes([["supported_aspect_ratios":["16:9","1:1","7:4"],"max_width":768]])==["576x576","448x256"])
        precondition(ImageCatalog.videoSizes([["max_width":512,"max_height":512]]).contains("512x512"))
        precondition(ImageCatalog.videoSizes([["vae":["spatial_compression_ratio":64],
            "supported_sizes":["704x448","768x512","576x1024"]]])==["768x512"])
    }

    @MainActor static func videoFixture(_ dir:URL,_ m:Model)throws->LocalModel {
        let pack=dir.appendingPathComponent("ltx-2.5-mlx-q8")
        try fm.createDirectory(at:pack,withIntermediateDirectories:true)
        for key in ["split_model","embedded_config","text_encoder_config","tokenizer"] {
            try Data("{}".utf8).write(to:pack.appendingPathComponent(key+".json"))
        }
        let header=Data(#"{"tensor":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#.utf8)
        let fixture=withUnsafeBytes(of:UInt64(header.count).littleEndian){Data($0)}+header+Data([1])
        for name in ["transformer-distilled","connector","text_encoder","audio_vae","vocoder",
                     "vae_decoder_conv","vae_encoder_conv","spatial_upscaler_x2_v1_0"] {
            try fixture.write(to:pack.appendingPathComponent(name+".safetensors"))
        }
        // Stub only the heavy inference tool. The launcher, worker, API and usage store run unchanged.
        let script=#"""
        #!/bin/sh
        set -eu
        case " $* " in
          *" -W 704 -H 448 -f 73 "*) ;;
          *" -W 512 -H 320 -f 25 "*) test -s source.png ;;
          *) exit 1 ;;
        esac
        printf '\000\000\000\020ftypisom0000\000\000\000\014moovAAAA\000\000\000\001mdat\000\000\000\000\000\000\000\024BBBB' > out.mp4
        """#
        let tool=dir.appendingPathComponent("ltx-2-mlx")
        for url in [tool,dir.appendingPathComponent("ffmpeg")] {
            try script.write(to:url,atomically:true,encoding:.utf8)
            try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:url.path)
        }
        m.portEnvironment["GLIMMER_LTX_CLI"]=tool.path
        m.portEnvironment["GLIMMER_VIDEO_PYTHON"]="/usr/bin/python3"
        let models=Catalog.files([pack.path],defaults:false,environment:m.portEnvironment,userHome:m.portHome,useIndex:false)
        guard models.count==1,let movie=models.first,movie.isVideo,movie.referenceLimit==1 else{throw Issue("Video model discovery")}
        precondition(movie.videoSizes==ImageOptions.videoSizes && ImageOptions.videoSizes.count>9)
        let config=pack.appendingPathComponent("embedded_config.json")
        let restricted=#"{"transformer":{"supported_resolutions":["512x512","704x480","512x512",[640,512],{"width":576,"height":1024},"1024x1024","bad"],"supported_aspect_ratios":["5:4","9:16","11:7"]}}"#
        try Data(restricted.utf8).write(to:config)
        precondition(ImageCatalog.inspect(pack,env:m.portEnvironment,user:m.portHome)?.0.videoSizes==["640x512","576x1024"])
        try Data(#"{"supported_sizes":["704x480"]}"#.utf8).write(to:config)
        precondition(ImageCatalog.inspect(pack,env:m.portEnvironment,user:m.portHome)==nil)
        try Data("{}".utf8).write(to:config)
        let part=pack.appendingPathComponent("vocoder.safetensors")
        try Data([1]).write(to:part)
        precondition(ImageCatalog.inspect(pack,env:m.portEnvironment,user:m.portHome)==nil)
        try fixture.write(to:part)
        return movie
    }

    // A sparse checkpoint and an sd-cli stand-in exercise the worker without user weights.
    @MainActor static func imageFixture(_ dir:URL,_ m:Model)throws->LocalModel {
        let file=dir.appendingPathComponent("sd-test.safetensors"),cli=dir.appendingPathComponent("sd-cli")
        var tensors=Object()
        for (n,name) in ["model.diffusion_model.layer","first_stage_model.layer","cond_stage_model.layer"].enumerated() {
            tensors[name]=["dtype":"U8","shape":[40000000],"data_offsets":[40000000*n,40000000*(n+1)]] as Object
        }
        let header=try JSONSerialization.data(withJSONObject:tensors)
        let prefix=withUnsafeBytes(of:UInt64(header.count).littleEndian){Data($0)}
        try (prefix+header).write(to:file)
        let handle=try FileHandle(forWritingTo:file)
        try handle.truncate(atOffset:UInt64(8+header.count+120000000))
        try handle.close()
        try fm.copyItem(at:URL(fileURLWithPath:"Resources/Icon.png"),to:dir.appendingPathComponent("input.png"))
        let fixture="""
        #!/bin/sh
        dir=$(dirname "$0")
        case " $* " in *" -W 1536 -H 1536 "*) ;; *) exit 1 ;; esac
        touch "$dir/rendering"
        i=0
        while [ ! -f "$dir/finish" ] && [ "$i" -lt 80 ]; do
            i=$((i+1))
            sleep 0.05
        done
        cp "$dir/input.png" out.png
        """
        try fixture.write(to:cli,atomically:true,encoding:.utf8)
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:cli.path)
        m.portEnvironment["GLIMMER_SD_CLI"]=cli.path
        m.portEnvironment["GLIMMER_IMAGE_PYTHON"]="/usr/bin/python3"
        m.imageHistoryRoot=dir.appendingPathComponent("history")
        guard let (model,_)=ImageCatalog.inspect(file,env:m.portEnvironment,user:m.portHome) else{throw Issue("Image fixture")}
        return model
    }

    @MainActor static func refreshedQueue(_ preferences:UserDefaults) async throws {
        let image="iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
        let host=LANHost(ip:"127.0.0.1",mask:"255.0.0.0",interface:"lo0"),key=String(repeating:"a",count:64)
        let one=LANAccess.alias,atlas=LocalModel(backend:.compatible,name:"Atlas",capabilities:["文本","视觉"])
        let vega=LocalModel(backend:.compatible,name:"Vega",capabilities:["文本","视觉"])
        var text=atlas
        text.capabilities=["文本"]
        for remote in [false,true] {
            for scenario in ["named","automatic","fallback"] {
                let server=LANServer(),scheduler=EngineScheduler(),blocker=UUID()
                defer {server.stop()}
                scheduler.enter(blocker,textModel:nil,on:.main){}
                var attempts=[String]()
                func catalog(_ models:[LocalModel])->LocalRouting {
                    LocalRouting(current:models[0],models:models,preferences:preferences,prepare:{item,_,_ in
                        attempts.append(item.name)
                        if scenario=="fallback" && item.id==atlas.id {throw EngineStartFailure()}
                        return nil // Observe the selected target without starting a model.
                    },record:{_,_ in preconditionFailure("Rejected request was counted")})
                }
                let initial=catalog([atlas]),base:String
                if remote {
                    base=try server.start(host:host,backendPort:1,model:one,verifier:LANVerifier(key),
                        one:true,scheduler:scheduler,routing:initial,onUsage:{_ in},onLoss:{}).url
                }else{
                    let port=try freePort(0)
                    try server.startLocal(port:port,backendPort:1,name:atlas.name,model:atlas.name,ollama:false,
                                          unified:true,scheduler:scheduler,routing:initial,onUsage:{_ in})
                    base="http://127.0.0.1:\(port)/v1"
                }
                var request=URLRequest(url:URL(string:base+"/chat/completions")!)
                request.httpMethod="POST"
                request.setValue("application/json",forHTTPHeaderField:"Content-Type")
                if remote {request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
                let part:Object=["type":"image_url","image_url":["url":"data:image/png;base64,"+image]]
                var body:Object=["model":one,"messages":[["role":"user","content":[part]]]]
                if scenario=="named" {body["text_model"]=atlas.name}
                request.httpBody=try JSONSerialization.data(withJSONObject:body)
                let task=Task {try await URLSession.shared.data(for:request)}
                for _ in 0..<200 where !server.activity.local {try await Task.sleep(for:.milliseconds(5))}
                guard server.activity.local,attempts.isEmpty else{throw Issue("Missing queued request \(remote) \(scenario)")}
                server.updateRouting(catalog([scenario=="fallback" ? atlas:text,vega]),unified:true)
                scheduler.leave(blocker)
                let (_,response)=try await task.value
                let expected=scenario=="named" ? []:scenario=="automatic" ? [vega.name]:[atlas.name,vega.name]
                guard attempts==expected,(response as? HTTPURLResponse)?.statusCode==(scenario=="named" ? 404:503)
                else{throw Issue("Wrong refreshed target \(remote) \(scenario) \(attempts)")}
            }
        }
        print("Local and LAN revalidation of queued, pinned and fallback requests OK")
    }

    @MainActor static func main() async throws {
        let root=URL(fileURLWithPath:CommandLine.arguments[1])
        let domain="local.mooebing.glimmer.routing."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        try imageNames(defaults)
        try modalities(defaults)
        try imageTools(defaults)
        try videoSelection(defaults)
        try await refreshedQueue(defaults)
        let config=root.appendingPathComponent(UUID().uuidString+".json")
        let client=#"{"providers":{"glimmer":{"settings":{"baseURL":"http://127.0.0.1:11744/v1"},"models":{"chat":{"modelID":"Glimmer One"},"image":{"modelID":"Glimmer One","type":"image"}}}}}"#
        try Data(client.utf8).write(to:config)
        defer {try? fm.removeItem(at:config)}
        func endpoint()->OpenCodeEndpoint {OpenCodeEndpoint.read(home:root,env:["OPENCODE_CONFIG":config.path])[0]}
        precondition(endpoint().models==[LANAccess.alias] && endpoint().sync(to:11745) && endpoint().port==11745)
        let separate=client.replacingOccurrences(of:#""image":{"modelID":"Glimmer One""#,with:#""image":{"modelID":"actual-image""#)
        try Data(separate.utf8).write(to:config)
        precondition(endpoint().models.count==2 && !endpoint().sync(to:11745))
        let tagged=LocalModel(backend:.ollama,name:"qwen:4bit")
        try Data(client.replacingOccurrences(of:"Glimmer One",with:"qwen:4bit:latest").utf8).write(to:config)
        precondition(OpenCodeEndpoint.match([endpoint()],tagged)==nil)
        try Data(separate.utf8).write(to:config)
        let m=Model(preferences:defaults)
        do {
            var model=LocalModel(backend:.gguf,name:"A",capabilities:["思考"])
            model.reasoningLevels=["none","low","high","xhigh"]
            let other=LocalModel(backend:.gguf,name:"B",capabilities:["思考"])
            let previous=m.selected
            m.selected=model
            m.setReasoningEffort("high",for:model)
            try check(m.reasoningEffort=="high" && defaults.string(forKey:model.effortKey)=="high","Save selected level")
            m.setReasoningEffort("medium",for:model)
            m.setReasoningEffort("none",for:model)
            try check(m.reasoningEffort=="high","No invented levels")
            m.selected=other
            m.setReasoningEffort("low",for:model)
            m.setReasoningEffort("high",for:other)
            try check(m.reasoningEffort=="auto" && defaults.object(forKey:other.effortKey)==nil,"Stale or unsupported level")
            m.selected=model
            try check(m.reasoningEffort=="high","Remember by model")
            m.setReasoningEffort("auto",for:model)
            try check(defaults.object(forKey:model.effortKey)==nil,"Restore default")
            m.selected=previous
        }
        let temp=root.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:temp,withIntermediateDirectories:false)
        defer {
            m.disableRouting()
            if let process=m.process,process.isRunning {process.terminate()}
            try? fm.removeItem(at:temp)
            defaults.removePersistentDomain(forName:domain)
        }
        // Services scans running llama.cpp aliases while checking its own Tiny.gguf.
        let first=temp.appendingPathComponent("DemandAlt.gguf"),second=temp.appendingPathComponent("Demand.gguf")
        try fm.copyItem(at:root.appendingPathComponent("Tiny.gguf"),to:first)
        try fm.copyItem(at:first,to:second)
        let a=LocalModel(backend:.gguf,name:"Demand",path:second.path)
        let b=LocalModel(backend:.gguf,name:"DemandAlt",path:first.path)
        let fixture=try fixtureEngine()
        defer {try? fm.removeItem(at:fixture)}
        m.base=fixture
        m.portHome=root
        m.portEnvironment=["OPENCODE_CONFIG":root.appendingPathComponent("unused.json").path]
        defaults.set(try freePort(11744),forKey:"enginePort")
        let image=try imageFixture(temp,m)
        m.models=[b,a,LocalModel(backend:.gguf,name:"Twin",path:first.path),
                      LocalModel(backend:.gguf,name:"Twin",path:second.path)]
        m.apply(a)
        m.setAutoConnect(true)
        m.enableRouting()
        let local=m.localAPIURL
        func check(_ ok:Bool,_ note:String) throws {
            if !ok {throw Issue("\(note): \(m.phase) \(m.error) \(m.shareError)")}
        }
        func wait(_ note:String,_ condition:()->Bool) async throws {
            for _ in 0..<800 {
                if condition() {return}
                try await Task.sleep(for:.milliseconds(25))
            }
            throw Issue("Timeout: \(note) \(m.error) \(m.shareError)")
        }
        func ids(_ base:String,_ key:String?=nil) async throws ->[String] {
            var req=try m.request("/models",at:base)
            if let key {req.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
            let (data,_)=try await m.session.data(for:req)
            let result=try JSONSerialization.jsonObject(with:data) as? Object
            return (result?["data"] as? [Object] ?? []).compactMap{$0["id"] as? String}
        }
        func chat(_ id:String?,_ base:String,_ key:String?=nil,messages:[Object]=[["role":"user","content":"Hi"]],hint:String?=nil,effort:String?=nil) async throws ->Int {
            var body:Object=["messages":messages,"max_tokens":1,"stream":false]
            body["reasoning_effort"]=effort
            body["model"]=id
            body["text_model"]=hint
            var req=try m.request("/chat/completions",body,at:base)
            req.timeoutInterval=30
            if let key {req.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
            let (_,res)=try await m.session.data(for:req)
            return (res as! HTTPURLResponse).statusCode
        }
        func calls(_ model:LocalModel,_ source:String="chat")->Int {
            m.usage.rows.filter{$0.modelID==model.usageID && $0.source==source}.reduce(0){$0+$1.values.calls}
        }
        let one=LANAccess.alias
        func picture(_ body:Object,edit:Bool=false,base:String?=nil,key:String?=nil)async throws->Int {
            let path=edit ? "/images/edits":"/images/generations"
            var request=try m.request(path,body,at:base ?? local)
            if let key {request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
            let (data,response)=try await m.session.data(for:request)
            let status=(response as! HTTPURLResponse).statusCode
            if status==200 {try check(ImageResult(data,elapsed:0) != nil,"Empty image result")}
            return status
        }
        try check(await ids(local)==[a.name,b.name,one],"Selected model first")
        for path in ["/opencode.json","/opencode/models"] {
            let (data,response)=try await m.session.data(for:m.request(path,at:local))
            let body=try JSONSerialization.jsonObject(with:data) as! Object
            try check((response as! HTTPURLResponse).statusCode==200,"Discovery without loading")
            if path.hasSuffix(".json") {
                let provider=(body["providers"] as? Object)?["glimmer-mac"] as? Object
                try check((provider?["settings"] as? Object)?["baseURL"] as? String==local &&
                          (provider?["discovery"] as? Object)?["path"] as? String==OpenCodeDiscovery.catalog,"OpenCode local bootstrap")
            }else{
                try check((body["data"] as? [Object])?.compactMap{$0["id"] as? String}==[a.name,b.name,one],"Agent chat catalog")
            }
        }
        // Refresh an existing client's short window without reloading the service or the model.
        let priorContext=defaults.object(forKey:b.contextKey)
        defaults.set(8.0,forKey:b.contextKey)
        for path in ["/models","/opencode/models"] {
            let (data,_)=try await m.session.data(for:m.request(path,at:local))
            let body=try JSONSerialization.jsonObject(with:data) as! Object
            let items=body["data"] as! [Object]
            try check(items.filter{[one,b.name].contains($0["id"] as! String)}.compactMap{$0["context_length"] as? Int}==[8192,8192],
                      "Configured limits on a live local listener")
        }
        defaults.set(priorContext,forKey:b.contextKey)
        let clipboard=NSPasteboard.withUniqueName()
        defer {clipboard.releaseGlobally()}
        m.copyAgentInfo(to:clipboard)
        let info=clipboard.string(forType:.string) ?? ""
        try check(info.contains("Glimmer · Mac（glimmer-mac）") && info.contains("Glimmer One") &&
                  info.contains("GET "+local+"/models") && info.contains("GET "+local+"/opencode.json") &&
                  info.contains("POST "+local+"/responses") && info.contains("POST "+local+"/chat/completions"),
                  "Agent connection uses the live listener")
        try check(info.contains(#"["Demand","DemandAlt"]"#) && !info.contains("Twin") &&
                  !info.contains(temp.path) && !info.contains("/images/") && !info.contains("/videos/") &&
                  !m.unifiedAccess && m.phase == .off,"Only routable local IDs, no engine wake or mode change")
        try check(await chat(one,local,messages:[])>=400,"Malformed alias request")
        try check(await picture(["model":one,"prompt":"hello"])>=400,"No image engine")
        try check(!m.unifiedAccess,"A probe changed modes")
        try check(await m.addService(m.port)==false,"Self-discovery")
        try check(await chat(nil,local)>=400,"Missing model")
        try check(await chat("Twin",local)>=400,"Ambiguous model")
        try check(await chat(b.path,local)>=400,"Path is not a model ID")
        try check(await chat(b.name,local,messages:[])>=400,"Empty chat")
        try check(await chat(b.name,local,messages:[[:]])>=400,"Malformed chat")
        try check(m.phase == .off && m.selected?.id==a.id && m.usage.rows.isEmpty,"Unexpected cold start")

        // A worker can exit between Process.run and its first readiness response.
        // A waiting Agent needs a retryable HTTP status and an intact listener.
        m.models.append(image)
        m.portEnvironment["GLIMMER_IMAGE_PYTHON"]="/usr/bin/false"
        try check(await picture(["model":image.name,"prompt":"hello"])==503,"Cold worker failure dropped the request")
        try await wait("Failed worker released"){m.phase == .off}
        m.portEnvironment["GLIMMER_IMAGE_PYTHON"]="/usr/bin/python3"
        m.models.removeAll{$0.id==image.id}
        m.apply(a)
        try check(await ids(local)==[a.name,b.name,one] && calls(image)==0,"Failed start affected the catalog or usage")
        try check(await chat(b.name,local)==200,"Cold start with a different selection")
        guard let original=m.process,original.isRunning,m.selected?.id==b.id else{throw Issue("Wrong engine")}
        m.models.append(image)
        try check(await ids(local)==[b.name,a.name,image.name,one],"Missing newly added model")
        try check(await picture(["model":one,"prompt":" "])>=400,"Invalid prompt")
        try check(await picture(["model":"unknown","prompt":"hello"])==404,"Wrong ID fell back to another image engine")
        try check(!m.unifiedAccess && m.selected?.id==b.id,"Bad image request changed mode")
        try check(await chat(image.name,local)==404,"Chat accepted an image model")
        try check(defaults.string(forKey:"autoConnectModel")==a.id,"Replaced the user's startup selection")
        try fm.removeItem(at:second)
        try check(await chat(a.name,local)>=400,"Missing switch target")
        try check(original.isRunning && m.selected?.id==b.id,"Failed preflight stopped the running engine")
        try fm.copyItem(at:first,to:second)
        m.generating=true
        try check(m.processingRequest,"Built-in chat did not activate the running light")
        try check(await chat(a.name,local)>=400,"In-flight chat was interrupted")
        try check(await chat(one,local)>=400 && !m.unifiedAccess,"Busy One switch")
        m.generating=false
        try check(!m.processingRequest,"Rejected switch kept the running light active")
        try check(original.isRunning && m.selected?.id==b.id,"Busy switch")
        let payload:Object=["model":image.name,"prompt":"hello","steps":2]
        let request=try m.request("/images/generations",payload,at:local)
        let generation=Task {try await m.session.data(for:request)}
        try await wait("Running light during local inference"){m.selected?.id==image.id && m.processingRequest}
        try Data().write(to:temp.appendingPathComponent("finish"))
        let (data,response)=try await generation.value
        try check((response as? HTTPURLResponse)?.statusCode==200 && ImageResult(data,elapsed:0) != nil,"Text to image")
        try await wait("Running light reset"){!m.processingRequest}
        try check(m.selected?.id==image.id && !original.isRunning,"Wrong image engine")
        try check(await chat(a.name,local)==200,"Switch while running")
        try check(m.selected?.id==a.id && m.localAPIURL==local,"Unstable switch")
        try await wait("Usage on the requested engines"){calls(a)==1 && calls(b)==1 && calls(image)==1}
        m.models.removeAll{$0.id==image.id}
        try check(await ids(local)==[a.name,b.name,one],"Removed model still advertised")
        m.stop()
        try await wait("Manual stop"){m.phase == .off}
        try check(!m.unifiedAccess,"Ordinary stop enabled One")
        try fm.removeItem(at:second)
        try check(await chat(a.name,local)==503,"Missing weights did not produce a retryable response")
        try await wait("Failed cold start"){m.phase == .off}
        try fm.copyItem(at:first,to:second)
        m.setSharing(true)
        try await wait("Authenticated standby"){m.access != nil}
        try check(m.shareStatus=="收到请求自动唤醒模型","Standby status")
        guard let lan=m.access?.url,let key=await m.shareKeyForCopy() else{throw Issue("No LAN credential")}
        try check(await ids(lan,key)==[a.name],"LAN exposed other models")
        try check(await chat(a.name,lan)==401,"Missing LAN key")
        try check(await chat(b.name,lan,key)>=400,"Remote model switch")
        try check(await chat(one,lan,key)>=400 && !m.unifiedAccess,"LAN changed mode")
        try check(m.phase == .off && m.selected?.id==a.id,"Unauthorized cold start")
        let network=Task {try await chat(a.name,lan,key)}
        try await wait("LAN cold start"){m.phase == .starting || m.phase == .loading}
        try check(await chat(a.name,local)==200,"Local request could not join the cold start")
        try check(await network.value==200,"LAN request lost during startup")
        try await wait("LAN attribution"){calls(a,"lan")==1 && calls(a)==2}
        let process=m.process
        try check(await chat(one,local)==200,"One activation on running model")
        try check(m.unifiedAccess && m.process === process && m.shareEnabled && m.localAPIURL==local,"One restarted model or moved listener")
        try await wait("One credentials"){m.oneSharing.access != nil}
        guard let oneURL=m.oneSharing.access?.url,let oneKey=await m.shareKeyForCopy(one:true) else{throw Issue("Missing One key")}
        try check(oneKey != key && m.access==nil,"LAN identities mixed")
        try check(await ids(oneURL,oneKey)==[one],"LAN listed private entries")
        try check(await chat(b.name,oneURL,oneKey)>=400 && m.unifiedAccess,"One LAN changed mode")
        m.setSharing(false,one:true)
        m.testIdleDelay = .milliseconds(150)
        m.setIdleEnabled(true)
        try await wait("Sleep"){m.sleeping && m.process==nil}
        try check(await ids(local)==[one,a.name,b.name],"One catalog")
        try check(await chat("unknown",local)>=400,"One accepted a missing ID")
        try check(await chat(b.name,local,messages:[])>=400,"One accepted malformed request")
        try check(m.unifiedAccess && m.sleeping && !m.waking,"One woke up on a rejected request")
        try fm.removeItem(at:first)
        try check(await chat(b.name,local)>=400 && m.unifiedAccess && m.sleeping,"Missing named model disabled One")
        try fm.copyItem(at:second,to:first)
        m.testIdleDelay = .seconds(30)
        try check(await chat(b.name,local)==200,"Temporary named switch from sleeping One")
        try check(!m.unifiedAccess && !m.shareEnabled && m.selected?.id==b.id && m.localAPIURL==local,"Wrong named target")
        try check(defaults.bool(forKey:"glimmerOneEnabled"),"Lost One preference")
        try await wait("Wake attribution"){calls(a)==3 && calls(b)==2 && calls(a,"lan")==1}
        try check(await chat(a.name,local)==200,"Chained named switch")
        try check(!m.unifiedAccess && !m.shareEnabled && m.selected?.id==a.id,"Restored One or opened LAN during handover")
        m.stop()
        try await wait("Restore One"){m.phase == .off && m.unifiedAccess}
        try check(await ids(local)==[one,a.name,b.name] && !m.shareEnabled,"Stopped endpoint lost")
        m.setUnifiedAccess(false)
        try check(await chat(one,local)==200 && m.unifiedAccess,"One cold start while disabled")
        try await wait("One used the current model"){m.selected?.id==a.id && calls(a)==5 && calls(b)==2}
        m.models.append(image)
        try check(await picture(["model":one,"prompt":"hello"])==200,"One image switch")
        try check(m.unifiedAccess && m.selected?.id==image.id && m.localAPIURL==local,"Wrong image target")
        try check(await chat(one,local)==200 && m.selected?.id==a.id,"One did not return to recent text model")
        try check(await picture(["prompt":"hello"])==200 && m.unifiedAccess,"Implicit image request")
        let ref=try Data(contentsOf:temp.appendingPathComponent("input.png")).base64EncodedString()
        try check(await picture(["model":image.name,"prompt":"edit","image":ref],edit:true)==200,"Named edit")
        try check(!m.unifiedAccess && m.selected?.id==image.id,"Same engine did not enter single mode")
        try await wait("Image and chat attribution"){calls(a)==6 && calls(image)==4}
        m.testIdleDelay = .milliseconds(150)
        m.setIdleMinutes(5)
        try await wait("Single model idle"){m.sleeping}
        try check(!m.unifiedAccess,"Idle release restored One too early")
        m.testIdleDelay = .seconds(30)
        try check(await picture(["prompt":"hello"])==200 && !m.unifiedAccess,"Implicit image request changed single mode")
        m.stop()
        try await wait("Restore One after image"){m.phase == .off && m.unifiedAccess}
        try check(await chat(b.name,local)==200 && !m.unifiedAccess,"Cold switch from One")
        m.process?.terminate()
        try await wait("Restore after engine exit"){m.phase == .off && m.unifiedAccess}
        try check(await chat(a.name,local)==200 && !m.unifiedAccess,"Select model before grant")
        m.setSharing(true)
        try await wait("Single only grant"){m.access != nil}
        m.stop()
        try await wait("Restore private One"){m.phase == .off && m.unifiedAccess}
        try check(!m.shareEnabled && m.oneSharing.access==nil,"Single model grant leaked to One")
        // A grant for One is not permission to expose the same file with a different key.
        try check(await chat(b.name,local)==200 && !m.shareEnabled,"Move to private model")
        m.stop()
        try await wait("One on private model"){m.phase == .off && m.unifiedAccess}
        m.setSharing(true,one:true)
        try await wait("One only grant"){m.oneSharing.access != nil}
        try check(await chat(b.name,local)==200 && !m.unifiedAccess,"Same target named request")
        try check(!m.shareEnabled && m.access==nil && defaults.bool(forKey:"oneShareEnabled"),"Leaked One grant to private single model")
        m.stop()
        try await wait("Restore One grant"){m.phase == .off && m.oneSharing.access != nil}
        try check(await chat(image.name,local)>=400 && m.unifiedAccess,"Invalid modality changed grant")
        try check(await chat(a.name,local)==200 && m.shareEnabled,"Previously authorized model lost grant")
        try check(await chat(b.name,local)==200 && !m.shareEnabled,"Chained private model exposed")
        try check(await chat(one,local)==200 && m.shareEnabled,"One preference lost during handover")
        try check(await chat(a.name,local)==200 && m.shareEnabled,"Authorized single model")
        m.setSharing(false)
        m.stop()
        try await wait("Manual LAN opt-out"){m.phase == .off && m.unifiedAccess}
        try check(!m.shareEnabled && !defaults.bool(forKey:"oneShareEnabled"),"Ignored manual sharing override")
        try check(await chat(a.name,local)==200 && !m.unifiedAccess,"Second temporary selection")
        m.setUnifiedAccess(true)
        m.setUnifiedAccess(false)
        m.stop()
        try await wait("Final stop"){m.phase == .off}
        try check(!m.unifiedAccess && !defaults.bool(forKey:"glimmerOneEnabled"),"Manual setting was overwritten")
        try check(defaults.string(forKey:"autoConnectModel")==a.id,"Overwrote startup preference")
        // A client can reach the listener before a manual launch has finished.
        let beforeStart=calls(a)
        m.start()
        let duringLaunch=try await chat(one,local)
        try check(duringLaunch==200 && m.phase == .ready && m.unifiedAccess && m.selected?.id==a.id,
                  "One request during manual launch returned \(duringLaunch)")
        try await wait("Launch accounting"){calls(a)==beforeStart+1}
        // Make the handover observable after the old process exits but before the next one starts.
        let beforeCancel=calls(b)
        m.readMemory={.low}
        let cancelled=Task {try await chat(b.name,local)}
        try await wait("Releasing for switch"){m.phase == .stopping && m.pending?.model.id==b.id}
        cancelled.cancel()
        _=try? await cancelled.value
        try await wait("Cancelled handover settled"){m.phase == .off || m.phase == .ready}
        m.readMemory=MemoryCondition.current
        try check(m.phase == .off && m.process==nil && m.selected?.id==a.id && m.unifiedAccess &&
                  calls(b)==beforeCancel && m.localAPIURL==local,"Cancelled handover launched another engine or lost One")
        m.setSharing(true,one:true)
        try await wait("One standby for manual launch"){m.oneSharing.access != nil}
        guard let sharedURL=m.oneSharing.access?.url,let sharedKey=await m.shareKeyForCopy(one:true) else {
            throw Issue("Missing standby credentials")
        }
        let beforeShared=calls(b,"lan")
        m.start()
        let sharedLaunch=try await chat(one,sharedURL,sharedKey,hint:b.name)
        try check(sharedLaunch==200 && m.selected?.id==b.id && m.oneSharing.access?.url==sharedURL &&
                  m.localAPIURL==local,"One LAN switch during manual launch returned \(sharedLaunch)")
        try await wait("Shared launch accounting"){calls(b,"lan")==beforeShared+1}
        m.setSharing(false,one:true)
        m.stop()
        try await wait("Stop after shared launch"){m.phase == .off}
        m.apply(a)
        m.setUnifiedAccess(false)
        print("Manual launch, local and LAN One handover, cancellation and accounting OK")
        // One active request plus three queued clients share a cold start. Repeated
        // stops must leave the same listener usable, and count each reply exactly once.
        for round in 1...3 {
            let before=calls(a)
            let burst=(0..<4).map{_ in Task {try await chat(a.name,local)}}
            for request in burst {try check(try await request.value==200,"Cold-start burst \(round)")}
            try await wait("Burst accounting"){calls(a)==before+burst.count}
            try check(m.phase == .ready && m.selected?.id==a.id && m.localAPIURL==local,"Burst switched engine")
            m.stop();m.stop()
            try await wait("Repeated stop"){m.phase == .off && m.process==nil}
            try check(await ids(local).contains(a.name),"Listener lost after repeated stop")
        }
        print("3 rounds of 4 concurrent cold-start requests and repeated stops passed")
        // Call the same address from an external client while alternating two image engines.
        let next=temp.appendingPathComponent("sd-second.safetensors")
        try fm.linkItem(at:URL(fileURLWithPath:image.path),to:next)
        guard let (secondImage,_)=ImageCatalog.inspect(next,env:m.portEnvironment,user:m.portHome)
        else{throw Issue("Second image fixture")}
        m.models.append(secondImage)
        m.models.append(LocalModel(backend:.gguf,name:image.name,path:first.path))
        try check(await ids(local).filter{$0==image.name}.count==1,"Duplicated API ID")
        let beforeImage=calls(image)
        m.setUnifiedAccess(true)
        try check(await picture(["model":image.name,"prompt":"hello"])==200,"Named cold start")
        try check(m.phase == .ready && m.selected?.id==image.id && !m.unifiedAccess,"Text name shadowed the image")
        let oldEngine=m.process
        func multipart(_ model:String,bytes:Data,hint:String?=nil,base:String?=nil,key:String?=nil) async throws->Int {
            let boundary="glimmer-"+UUID().uuidString
            var request=try m.request("/images/edits",at:base ?? local)
            if let key {request.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
            request.httpMethod="POST"
            request.setValue("multipart/form-data; boundary=\"\(boundary)\"",forHTTPHeaderField:"Content-Type")
            var data=Data()
            var fields=[("model",model),("prompt","编辑图片"),("steps","2")]
            if let hint {fields.append(("image_model",hint))}
            for (key,value) in fields {
                data+=Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(key)\"\r\n\r\n\(value)\r\n".utf8)
            }
            data+=Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"image[]\"; filename=\"input.png\"\r\nContent-Type: image/png\r\n\r\n".utf8)
            data+=bytes
            data+=Data("\r\n--\(boundary)--\r\n".utf8)
            request.httpBody=data
            let (result,res)=try await m.session.data(for:request)
            let status=(res as! HTTPURLResponse).statusCode
            if status==200 {try check(ImageResult(result,elapsed:0) != nil,"Invalid edit response")}
            return status
        }
        try check(await multipart("SD Second",bytes:Data("bad".utf8))==400,"Unverified input triggered load")
        try check(m.process===oldEngine && oldEngine?.isRunning==true && calls(secondImage)==0,"Invalid edit changed model")
        try check(await multipart("SD Second",bytes:Data(base64Encoded:ref)!)==200,"Multipart edit did not switch engines")
        try check(m.selected?.id==secondImage.id && m.phase == .ready && oldEngine?.isRunning==false,"Wrong edit engine")
        try check(await picture(["model":"sd-test.safetensors","prompt":"hello"])==200,"Image to image by file name")
        try await wait("Image attribution"){calls(image)==beforeImage+2 && calls(secondImage)==1}
        try check(m.localAPIURL==local && m.selected?.id==image.id,"Image switch moved listener")
        m.stop()
        try await wait("Restore One after multiple image switches"){m.phase == .off && m.unifiedAccess}
        try check(await picture(["model":one,"image_model":"missing","prompt":"x"])>=400 && m.phase == .off,"Unrecognized override started an engine")
        try check(await picture(["model":one,"image_model":secondImage.name,"prompt":"x"])==200 && m.unifiedAccess && m.selected?.id==secondImage.id,"Explicit One generation")
        try check(await multipart(one,bytes:Data(base64Encoded:ref)!,hint:image.name)==200 && m.unifiedAccess && m.selected?.id==image.id,"Explicit One multipart edit")
        try await wait("One image attribution"){calls(image)==beforeImage+3 && calls(secondImage)==2}
        m.stop()
        try await wait("One stop"){m.phase == .off}
        m.setSharing(true,one:true)
        try await wait("One LAN standby"){m.oneSharing.access != nil}
        guard let remote=m.oneSharing.access?.url,let token=await m.shareKeyForCopy(one:true) else{throw Issue("No One listener")}
        let listener=m.oneSharing.id
        let body:Object=["model":one,"prompt":"hello"]
        try check(await picture(body,base:remote,key:key)==401,"Single key allowed a One switch")
        try check(await picture(["model":secondImage.name,"prompt":"x"],base:remote,key:token)>=400,"LAN bypassed One")
        try check(await picture(["model":one,"image_model":"unknown","prompt":"x"],base:remote,key:token)>=400 && m.phase == .off,"Invalid LAN override started engine")
        let previousLAN=Dictionary(uniqueKeysWithValues:[a,b].map{($0.id,calls($0,"lan"))})
        try check(await chat(one,remote,token)==200,"One LAN cold switch to text")
        guard let textModel=m.selected,!textModel.isImage else{throw Issue("LAN text target")}
        try check(await picture(body,base:remote,key:token)==200 && m.selected?.id==image.id,"One LAN auto image")
        // A different local client may preconnect without sending an HTTP request.
        do {
            let fd=socket(AF_INET,SOCK_STREAM,0)
            try check(fd>=0,"Local preconnection socket")
            defer {close(fd)}
            var peer=sockaddr_in()
            peer.sin_len=UInt8(MemoryLayout<sockaddr_in>.size)
            peer.sin_family=sa_family_t(AF_INET)
            peer.sin_port=UInt16(m.port).bigEndian
            peer.sin_addr.s_addr=inet_addr("127.0.0.1")
            let result=withUnsafePointer(to:&peer) {$0.withMemoryRebound(to:sockaddr.self,capacity:1) {
                Darwin.connect(fd,$0,socklen_t(MemoryLayout<sockaddr_in>.size))
            }}
            try check(result==0,"Local preconnection failed")
            // A second connection returning its catalog confirms the relay accepted the first one.
            try check(await ids(local).contains(one),"Local catalog unavailable during preconnect")
            try check(m.updateBusy,"Update must still respect a preconnected client")
            let status=try await multipart(one,bytes:Data(base64Encoded:ref)!,hint:secondImage.name,base:remote,key:token)
            try check(status==200 && m.selected?.id==secondImage.id,"One LAN edit with a local preconnection returned \(status)")
        }
        try check(await chat(one,remote,token)==200 && m.selected?.id==textModel.id,"One LAN return to text")
        try await wait("One LAN statistics"){calls(image,"lan")==1 && calls(secondImage,"lan")==1 && calls(textModel,"lan")==previousLAN[textModel.id,default:0]+2}
        try check(m.unifiedAccess && m.oneSharing.id==listener && m.oneSharing.access?.url==remote,"One LAN listener changed")
        try check(await ids(remote,token)==[one],"One LAN leaked catalog")
        for (localFirst,replaced) in [(true,true),(true,false),(false,false)] {
            let marker=temp.appendingPathComponent("finish")
            try fm.removeItem(at:marker)
            let active=Task {try await picture(body,base:localFirst ? local:remote,key:localFirst ? nil:token)}
            try await wait("Cross-listener image activation"){m.processingRequest && m.selected?.isImage==true}
            if localFirst {
                let cancelled=Task {try await chat(one,remote,token)}
                try await wait("LAN text queued"){m.oneSharing.activity.local && !m.oneSharing.activity.generating}
                cancelled.cancel()
                _=try? await cancelled.value
                try await wait("LAN queue cancellation"){!m.oneSharing.activity.local}
            }
            let queued=Task {try await chat(one,localFirst ? remote:local,localFirst ? token:nil)}
            try await wait("Text admitted behind image"){localFirst ? m.oneSharing.activity.local:m.localInUse}
            try check(m.selected?.isImage==true && m.processingRequest,"Interrupted active One generation")
            m.draft="keep this draft"
            m.send()
            try check(!m.generating && m.draft=="keep this draft","Conversation displaced the queued model change")
            m.draft=""
            try check(await ids(remote,token)==[one],"Queued switch blocked discovery")
            // Publish the same catalog change as a completed refresh while the text request waits.
            guard let index=m.models.firstIndex(where:{$0.id==textModel.id}) else{throw Issue("Missing queued text model")}
            let original=m.models[index]
            if replaced {m.models[index].size+=1}
            else {m.models[index].modelName="Updated display title"}
            try Data().write(to:marker)
            try check(await active.value==200,"Cross-listener image response")
            let code=try await queued.value
            m.models[index]=original
            if replaced {
                try check(code==503 && m.selected?.isImage==true,"Queued request switched to replacement weights")
                continue
            }
            try check(code==200 && m.selected?.id==textModel.id,"Queued One text returned \(code)")
        }
        try await wait("Cancelled request excluded from usage"){calls(textModel,"lan")==previousLAN[textModel.id,default:0]+3}
        print("One local/LAN switches, queue cancellation and usage OK")
        let interrupted=Task {try await picture(body,base:remote,key:token)}
        try await wait("In-flight engine startup"){m.selected?.isImage==true && (m.phase == .starting || m.phase == .loading)}
        interrupted.cancel()
        _=try? await interrupted.value
        try await wait("Disconnected during startup"){!m.oneSharing.activity.local}
        let retry=try await chat(one,local)
        try check(retry==200 && m.selected?.id==textModel.id,"Request after cancelled activation returned \(retry)")
        print("One can switch after a disconnected loading client OK")
        let movie=try videoFixture(temp,m)
        m.models.append(movie)
        func video(_ body:Object,base:String?=nil,key:String?=nil)async throws->Int {
            var req=try m.request("/videos/generations",body,at:base ?? local)
            if let key {req.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
            let (data,res)=try await m.session.data(for:req)
            let status=(res as! HTTPURLResponse).statusCode
            if status==200 {
                try check(ImageResult(data,elapsed:1,video:true) != nil && ImageResult(data,elapsed:1)==nil,"Video response")
            }
            return status
        }
        let clip:Object=["model":one,"prompt":"dawn"]
        try check(await video(clip,base:remote,key:"wrong")==401,"Unauthorized LAN video")
        try check(await video(["model":movie.name,"prompt":"x"],base:remote,key:token)>=400,"Single ID on One LAN")
        try check(await video(["model":one,"prompt":"x","video_model":image.name])>=400,"Wrong video hint")
        try check(await video(["model":one,"prompt":"x","image_model":image.name])>=400,"Image hint on video")
        try check(await picture(["model":one,"prompt":"x","video_model":movie.name])>=400,"Video hint on image")
        try check(await video(["model":one,"prompt":"x","seconds":6])>=400 && m.selected?.id==textModel.id,"Invalid video changed model")
        try check(await video(clip,base:remote,key:token)==200 && m.selected?.id==movie.id,"One LAN auto video")
        try check(await picture(body,base:remote,key:token)==200 && m.selected?.isVideo==false,"Video to image")
        try check(await video(["model":one,"video_model":movie.name,"prompt":"move","image":ref,
                               "seconds":1,"size":"512x320"])==200 && m.selected?.id==movie.id,"Image to explicit video")
        try await wait("Video attribution"){calls(movie)==1 && calls(movie,"lan")==1}
        m.imageSize="512x320"
        m.setVideoSeconds(1)
        m.draft="dawn"
        m.imageInputs=[Data(base64Encoded:ref)!]
        m.send()
        try await wait("Chat movie"){!m.generating}
        guard let path=m.turns.last?["image"],path.hasSuffix(".mp4"),fm.fileExists(atPath:path) else{throw Issue("Video chat "+m.error)}
        m.clearChat()
        try check(!fm.fileExists(atPath:path),"Cleared movie left on disk")
        try check(await chat(one,remote,token)==200 && m.selected?.id==textModel.id,"Video to text")
        try check(m.unifiedAccess && m.localAPIURL==local && m.oneSharing.id==listener,"Video moved listener")
        print("Video discovery, One LAN text to video to image, image to video to text, chat cleanup and usage OK")
        let otherText=textModel.id==a.id ? b:a
        let before=calls(otherText,"lan")
        try check(await chat(one,remote,"wrong",hint:otherText.name)==401 && m.selected?.id==textModel.id,"Unauthorized text switch")
        try check(await chat(one,remote,token,hint:otherText.name)==200 && m.selected?.id==otherText.id,"One LAN named text switch")
        try await wait("Named text usage"){calls(otherText,"lan")==before+1}
        try check(await chat(one,local,hint:textModel.name)==200 && m.selected?.id==textModel.id,"One local named text switch")
        try check(m.unifiedAccess && m.oneSharing.id==listener && m.oneSharing.access?.url==remote,"Text selector moved listener")
        do {
            // Give the tiny fixture a real per-model scale without changing its weights.
            let original=m.selected!,index=m.models.firstIndex{$0.id==original.id}!
            var tuned=original
            tuned.reasoningLevels=["none","low","high"]
            m.selected=tuned
            m.models[index]=tuned
            try check(await chat(one,remote,"wrong",effort:"low")==401 && m.reasoningEffort=="high","Unauthorized effort")
            try check(await chat(one,local,effort:"LOW")==200,"Local One effort")
            try await wait("Local effort reflected in slider"){m.reasoningEffort=="low"}
            try check(defaults.string(forKey:tuned.effortKey)=="low","Missing saved agent effort")
            try check(await chat(one,local,effort:"none")==200 && m.reasoningEffort=="low","Invalid effort changed preference")
            try check(await chat(one,remote,token,effort:"high")==200,"LAN One effort")
            try await wait("Shared effort reflected in slider"){m.reasoningEffort=="high"}
            let sent=ContinuousClock.now
            m.setReasoningEffort("low",for:tuned)
            m.setReasoningEffort("high",for:tuned,sentAt:sent)
            try check(m.reasoningEffort=="low" && defaults.string(forKey:otherText.effortKey)==nil,"Late response or cross-model preference")
            m.setReasoningEffort("auto",for:tuned)
            m.selected=original
            m.models[index]=original
            print("Agent effort, local and shared One, manual selection and stale requests OK")
        }
        m.setSharing(false,one:true)
        m.stop()
        try await wait("LAN One stop"){m.phase == .off}
        let named:Object=["model":movie.name,"prompt":"move","image":ref]
        try check(await video(named)==200 && !m.unifiedAccess && m.selected?.id==movie.id,"Single video cold start")
        try check(m.imageSize=="512x320" && m.videoSeconds==1,"Per-model video preferences")
        m.setSharing(true)
        try await wait("Single video standby"){m.access != nil}
        guard let single=m.access?.url,let singleKey=await m.shareKeyForCopy() else{throw Issue("Missing video credential")}
        try check(await ids(single,singleKey)==[movie.name],"Single video exposed catalog")
        try check(await chat(one,single,singleKey)>=400,"Switched out of single video via LAN")
        try check(await picture(named,base:single,key:singleKey)>=400,"Picture route accepted video")
        try check(await video(clip,base:single,key:singleKey)>=400,"One ID accepted by single video")
        try check(await video(named,base:single,key:singleKey)==200,"Authenticated single video")
        try await wait("Single video statistics"){calls(movie,"lan")==2 && calls(movie)==3}
        m.setSharing(false)
        m.stop()
        try await wait("Video stop restores One"){m.phase == .off && m.unifiedAccess}
        print("Single video, preferences, authenticated sharing and One restoration OK")
        print("One LAN cold text, automatic generation, explicit multipart edit, text return, stable authorization and usage OK")
        print("Cold image launch, multipart validation, two image engines, stable address, One and usage OK")
        // A single-model LAN request has no routing target. It must still share
        // the worker with a named local client and the built-in conversation.
        try check(await picture(payload)==200 && !m.unifiedAccess,"Named image startup")
        m.setSharing(true)
        try await wait("Single image standby"){m.access != nil}
        guard let shared=m.access?.url,let secret=await m.shareKeyForCopy() else{throw Issue("Missing image credential")}
        let finish=temp.appendingPathComponent("finish"),rendering=temp.appendingPathComponent("rendering")
        for localFirst in [true,false] {
            let localBefore=calls(image),remoteBefore=calls(image,"lan")
            try fm.removeItem(at:finish)
            try fm.removeItem(at:rendering)
            let active=Task {try await picture(payload,base:localFirst ? local:shared,key:localFirst ? nil:secret)}
            try await wait("Named image in worker"){fm.fileExists(atPath:rendering.path)}
            try check(await picture(payload,base:shared,key:"invalid")==401,"Unauthorized image joined queue")
            let queued:Task<Int,Error>?
            if localFirst {
                queued=Task {try await picture(payload,base:shared,key:secret)}
                try await wait("Named LAN client admitted"){m.sharing.activity.local}
                try check(!m.sharing.activity.generating,"Named LAN generation overlapped local worker")
            }else {
                m.draft="hello"
                m.send()
                queued=nil
                try await wait("Conversation admitted"){m.localInUse}
            }
            try check(await ids(shared,secret)==[image.name],"Discovery blocked by queued image")
            try Data().write(to:finish)
            try check(await active.value==200,"Interrupted image")
            if let queued {try check(await queued.value==200,"Waiting image failed")}
            else {
                try await wait("Waiting conversation finished"){!m.generating}
                try check(m.turns.last?["image"] != nil,"Conversation image lost")
                m.clearChat()
            }
            try await wait("Single image accounting"){calls(image)==localBefore+1 && calls(image,"lan")==remoteBefore+1}
        }
        m.setSharing(false)
        m.stop()
        try await wait("Named image stop"){m.phase == .off}
        print("Named images, LAN and built-in conversation serialized with independent usage OK")
        // The relay can finish writing its response before the UI saves the
        // image. A subsequent model switch must let the conversation settle.
        for cancel in [false,true] {
            try check(await picture(payload)==200,"Image before queued switch")
            try fm.removeItem(at:finish)
            try fm.removeItem(at:rendering)
            let baseline=calls(image)
            m.draft="interactive"
            m.send()
            try await wait("Conversation worker active"){fm.fileExists(atPath:rendering.path)}
            let next=Task {try await chat(one,local)}
            try await Task.sleep(for:.milliseconds(80))
            if cancel {m.reply?.cancel()}
            try Data().write(to:finish)
            let result=try await next.value
            try check(result==200 && m.selected?.isImage==false && !m.generating,"Post-conversation switch returned \(result)")
            try check(calls(image)==baseline+(cancel ? 0:1),"Wrong conversation usage")
        }
        m.stop()
        try await wait("Final cleanup"){m.phase == .off}
        // The first choice disappeared after discovery. Named requests must still fail.
        m.models=[a,b,image,secondImage]
        m.apply(a)
        let localA=calls(a),localB=calls(b)
        try Data("invalid".utf8).write(to:second,options:.atomic)
        try check(await chat(one,local)==503 && m.selected?.id==a.id,"Corrupt weights silently switched")
        try await wait("Corrupt GGUF released"){m.phase == .off}
        try fm.removeItem(at:second)
        try check(await chat(one,local,hint:a.name)==503 && m.selected?.id==a.id,"Named text silently switched")
        try await wait("Pinned failure released"){m.phase == .off}
        try check(await chat(one,local)==200 && m.selected?.id==b.id,"Automatic cold start did not use the spare")
        try await wait("Fallback local usage"){calls(a)==localA && calls(b)==localB+1}
        try fm.copyItem(at:first,to:second)
        m.setSharing(true,one:true)
        try await wait("Fallback share"){m.oneSharing.access != nil}
        guard let url=m.oneSharing.access?.url,let auth=await m.shareKeyForCopy(one:true) else{throw Issue("No fallback listener")}
        let remoteA=calls(a,"lan"),remoteB=calls(b,"lan")
        m.testIdleDelay = .milliseconds(150)
        m.setIdleEnabled(false)
        m.setIdleEnabled(true)
        try await wait("Idle before fallback"){m.sleeping && m.process==nil}
        m.testIdleDelay = .seconds(30)
        try fm.removeItem(at:first)
        try check(await chat(one,url,"invalid")==401 && m.sleeping,"Invalid key triggered fallback")
        try check(await chat(one,url,auth)==200 && m.selected?.id==a.id,"LAN did not recover from failed wake")
        try await wait("Fallback network usage"){calls(a,"lan")==remoteA+1 && calls(b,"lan")==remoteB}
        defaults.set([image.id],forKey:"recentEngines")
        defaults.set(["size":"512x512"],forKey:"imageOptions."+image.usageID)
        m.models=[a,b,image,secondImage]
        try fm.removeItem(at:URL(fileURLWithPath:image.path))
        let originalLAN=calls(image,"lan"),backupLAN=calls(secondImage,"lan")
        try check(await picture(["model":one,"image_model":image.name,"prompt":"x"],base:url,key:auth)==503 &&
                  m.selected?.id==a.id,"Explicit image switched after preflight failure")
        try check(await picture(body,base:url,key:auth)==200 && m.selected?.id==secondImage.id,"Image fallback or spare defaults")
        try await wait("Fallback image usage"){calls(image,"lan")==originalLAN && calls(secondImage,"lan")==backupLAN+1}
        try check(m.localAPIURL==local && m.oneSharing.access?.url==url,"Fallback moved a listener")
        m.setSharing(false,one:true)
        m.stop()
        try await wait("Stop spare"){m.phase == .off}
        print("One startup fallback, idle recovery, pinned IDs, authorization, media defaults and metering OK")
        try fm.copyItem(at:second,to:first)
        m.readMemory={.normal}
        m.models=[a,b]
        m.apply(a)
        for _ in 0..<3 {
            m.usage.record(UsageCount(calls:1,reported:1,output:12,timedTokens:12,seconds:1),model:a)
            m.usage.record(UsageCount(calls:1,reported:1,output:40,timedTokens:40,seconds:1),model:b,lan:true)
        }
        try check(await chat(one,local)==200 && m.selected?.id==b.id,"Cold routing ignored faster model")
        try check(await chat(one,local,hint:a.name)==200 && m.selected?.id==a.id,"Faster model overrode named ID")
        try check(await chat(one,local)==200 && m.selected?.id==a.id,"Performance displaced a ready model")
        m.stop()
        try await wait("Stop adaptive choice"){m.phase == .off}
        print("Cold history selection, pinned and warm model continuity OK")
        m.disableRouting()
        do {
            _=try await ids(local)
            throw Issue("Endpoint survived quit")
        } catch where listenerClosed(error) {}
        print("On-demand text/image switching, One, authenticated cold start and per-model usage OK")
    }
}
