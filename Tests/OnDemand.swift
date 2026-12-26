import Foundation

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

    static func modalities(_ prefs:UserDefaults)throws {
        let one=LANAccess.alias,chat="/v1/chat/completions"
        let text=LocalModel(backend:.ollama,name:"text",capabilities:["text","tools"])
        let vision=LocalModel(backend:.ollama,name:"vision",capabilities:["vision"])
        let editor=LocalModel(backend:.image,name:"edit",capabilities:["图像编辑"],imagePipeline:"qwen21")
        let h3=LocalModel(backend:.image,name:ImageCatalog.h3ID,capabilities:["文生图"],modelFormat:"MLX")
        let both=LocalModel(backend:.image,name:text.name,capabilities:["文生图","图像编辑","图生图"])
        func routing(_ models:[LocalModel])->LocalRouting {
            LocalRouting(current:models[0],models:models,preferences:prefs,prepare:{_,_,_ in nil},record:{_,_ in})
        }
        let catalog=routing([text,vision,editor,h3,both])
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
        let editOnly=routing([editor]).listing([one])[0]
        precondition(editOnly["output_modalities"] as? [String]==["image"] && (editOnly["capabilities"] as? Object)?["image_generation"] as? Bool==false)
        let messages:Object=["messages":[["role":"user","content":[["type":"image_url","image_url":["url":"data:image/png;base64,AA=="]]]]]]
        let requests:[(String,Object)]=[(chat,messages),("/v1/responses",["input":[["content":[["type":"input_image"]]]]]),
                                      ("/api/chat",["messages":[["images":["AA=="]]]]),("/api/generate",["images":["AA=="]])]
        for (route,body) in requests {
            let picked=try catalog.target(one,route:route,body:body)
            let named=try catalog.target(text.name,route:route,body:body)
            precondition(picked.id==vision.id && named.id==text.id)
        }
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

    @MainActor static func main() async throws {
        let root=URL(fileURLWithPath:CommandLine.arguments[1])
        let domain="local.mooebing.glimmer.routing."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        try imageNames(defaults)
        try modalities(defaults)
        let config=root.appendingPathComponent(UUID().uuidString+".json")
        let client=#"{"providers":{"glimmer":{"settings":{"baseURL":"http://127.0.0.1:11744/v1"},"models":{"chat":{"modelID":"Glimmer One"},"image":{"modelID":"Glimmer One","type":"image"}}}}}"#
        try Data(client.utf8).write(to:config)
        defer {try? fm.removeItem(at:config)}
        func endpoint()->OpenCodeEndpoint {OpenCodeEndpoint.read(home:root,env:["OPENCODE_CONFIG":config.path])[0]}
        precondition(endpoint().models==[LANAccess.alias] && endpoint().sync(to:11745) && endpoint().port==11745)
        let separate=client.replacingOccurrences(of:#""image":{"modelID":"Glimmer One""#,with:#""image":{"modelID":"actual-image""#)
        try Data(separate.utf8).write(to:config)
        precondition(endpoint().models.count==2 && !endpoint().sync(to:11745))
        let m=Model(preferences:defaults)
        let temp=root.appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at:temp,withIntermediateDirectories:false)
        defer {
            m.disableRouting()
            if let process=m.process,process.isRunning {process.terminate()}
            try? fm.removeItem(at:temp)
            defaults.removePersistentDomain(forName:domain)
        }
        let first=temp.appendingPathComponent("Tiny.gguf"),second=temp.appendingPathComponent("Demand.gguf")
        try fm.copyItem(at:root.appendingPathComponent("Tiny.gguf"),to:first)
        try fm.copyItem(at:first,to:second)
        let a=LocalModel(backend:.gguf,name:"Demand",path:second.path)
        let b=LocalModel(backend:.gguf,name:"Tiny",path:first.path)
        m.base=URL(fileURLWithPath:ProcessInfo.processInfo.environment["HALO_TEST_ENGINE"]!)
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
        func chat(_ id:String?,_ base:String,_ key:String?=nil,messages:[Object]=[["role":"user","content":"Hi"]]) async throws ->Int {
            var body:Object=["messages":messages,"max_tokens":1,"stream":false]
            body["model"]=id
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
        print("12 concurrent cold-start requests and repeated stops passed")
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
        try check(await multipart(one,bytes:Data(base64Encoded:ref)!,hint:secondImage.name,base:remote,key:token)==200 && m.selected?.id==secondImage.id,"One LAN edit target")
        try check(await chat(one,remote,token)==200 && m.selected?.id==textModel.id,"One LAN return to text")
        try await wait("One LAN statistics"){calls(image,"lan")==1 && calls(secondImage,"lan")==1 && calls(textModel,"lan")==previousLAN[textModel.id,default:0]+2}
        try check(m.unifiedAccess && m.oneSharing.id==listener && m.oneSharing.access?.url==remote,"One LAN listener changed")
        try check(await ids(remote,token)==[one],"One LAN leaked catalog")
        m.setSharing(false,one:true)
        m.stop()
        try await wait("LAN One stop"){m.phase == .off}
        print("One LAN cold text, automatic generation, explicit multipart edit, text return, stable authorization and usage OK")
        print("Cold image launch, multipart validation, two image engines, stable address, One and usage OK")
        m.disableRouting()
        do {
            _=try await ids(local)
            throw Issue("Endpoint survived quit")
        } catch let error as URLError where [.cannotConnectToHost,.networkConnectionLost].contains(error.code) {}
        print("On-demand text/image switching, One, authenticated cold start and per-model usage OK")
    }
}
