import Foundation
import Combine
import ImageIO

// No user models, keychain, preferences or external listeners. Optionally exercise a
// real, disposable Diffusers pipeline by passing its directory and the venv Python.
@main struct ImageTests {
    static func checkMultipart()throws {
        let pixel=CGContext(data:nil,width:1,height:1,bitsPerComponent:8,bytesPerRow:4,space:CGColorSpaceCreateDeviceRGB(),
                            bitmapInfo:CGImageAlphaInfo.noneSkipLast.rawValue)!.makeImage()!
        func reference(_ type:String)->Data {
            let bytes=NSMutableData()
            let output=CGImageDestinationCreateWithData(bytes,type as CFString,1,nil)!
            CGImageDestinationAddImage(output,pixel,nil)
            precondition(CGImageDestinationFinalize(output))
            return bytes as Data
        }
        let png=reference("public.png"),jpg=reference("public.jpeg")
        // Exercise every padding length at the relay's base64 block boundary.
        for tail in 0...2 {
            let size=3*65536+tail
            var clip=Data(repeating:0,count:size)
            for (offset,tag,length) in [(0,"ftyp",16),(16,"moov",16),(32,"mdat",size-32)] {
                clip.replaceSubrange(offset..<offset+4,with:withUnsafeBytes(of:UInt32(length).bigEndian){Data($0)})
                clip.replaceSubrange(offset+4..<offset+8,with:tag.utf8)
            }
            let payload=try JSONSerialization.data(withJSONObject:["data":[["b64_json":clip.base64EncodedString()]]])
            let wire=try ImageResult(payload,elapsed:0.5,video:true)!.publicResponse()
            precondition(ImageResult(wire,elapsed:0,video:true)?.bytes==clip)
        }
        let item=["b64_json":png.base64EncodedString(),"path":"/private/worker"]
        for invalid:Object in [["status":"cancelled"],["error":["message":"failed"]],["data":[item,item]]] {
            let data=try JSONSerialization.data(withJSONObject:invalid.merging(["data":[item]]){first,_ in first})
            precondition(ImageResult(data,elapsed:1)==nil)
        }
        for fields:Object in [[:],["prompt_tokens":7],["completion_tokens":9],["total_tokens":17],
                              ["prompt_tokens":7,"total_tokens":9,"prompt_tokens_details":["cached_tokens":0]],
                              ["prompt_tokens":7,"completion_tokens":10,"total_tokens":17,"prompt_tokens_details":["cached_tokens":3]]] {
            let stats=fields.merging(["path":"/private/worker","generation_seconds":2.0,"estimated":false]){first,_ in first}
            let raw:Object=["model":"/private/worker","data":[item],"usage":stats]
            let result=ImageResult(try JSONSerialization.data(withJSONObject:raw),elapsed:1)!
            let wire=try result.publicResponse()
            precondition(!String(decoding:wire,as:UTF8.self).contains("private"))
            let expected=fields.merging(["generation_seconds":2.0,"estimated":false]){first,_ in first}
            let body=try JSONSerialization.jsonObject(with:wire) as! Object
            precondition((body["usage"] as? NSDictionary)?.isEqual(to:expected)==true)
            let parsed=ImageResult(wire,elapsed:3)!
            precondition(parsed.bytes==png && parsed.usage==result.usage)
        }
        let boundary="----GlimmerBoundary_A-7"
        let contentType="multipart/form-data; boundary=\"\(boundary)\""
        func part(_ name:String,_ data:Data,_ file:String="",_ type:String="")->Data {
            let filename=file.isEmpty ? "":"; filename=\"\(file)\""
            let mime=type.isEmpty ? "":"\r\nContent-Type: \(type)"
            let header="--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\(filename)\(mime)\r\n\r\n"
            return Data(header.utf8)+data+Data("\r\n".utf8)
        }
        func field(_ name:String,_ value:String)->Data {part(name,Data(value.utf8))}
        let prompt="测试\r\n--\(boundary)x\r\n--\(boundary)--x\r\nsecond line"
        let common=field("prompt",prompt)+field("model","fixture")+field("n","1")
        let end=Data("--\(boundary)--\r\n".utf8)
        let file=part("image",png,"photo;01.png","image/png")
        let fields=common+field("steps","8")+field("size","512x512")+field("strength","0.6")+field("response_format","b64_json")
        let body=try ImageOptions.multipart(fields+file+end,contentType:contentType)
        let single=ImageOptions(LocalModel(backend:.image,name:"fixture",capabilities:["图像编辑","图生图"]))!
        let encoded=try single.payload(body,route:ImageOptions.edit,publicID:"fixture",engineID:"engine",local:true)
        let decoded=try JSONSerialization.jsonObject(with:encoded) as! Object
        precondition(decoded["prompt"] as? String==prompt && decoded["model"] as? String=="engine")
        precondition(decoded["strength"] as? Double==0.6 && decoded["steps"] as? Int==8 && decoded["image"] as? String==png.base64EncodedString())
        let multi=ImageOptions(LocalModel(backend:.image,name:"fixture",capabilities:["图像编辑"],imagePipeline:"QwenImage21Pipeline"))!
        for name in ["image","image[]","images","images[]"] {
            let pair=part(name,jpg,"a.jpg","image/jpeg")+part(name,png,"b.png","application/octet-stream")
            let content=try ImageOptions.multipart(pair+common+end.dropLast(2),contentType:"multipart/form-data; boundary=\(boundary)")
            precondition(content["images"] as? [String]==[jpg.base64EncodedString(),png.base64EncodedString()])
            precondition((try? single.payload(content,route:ImageOptions.edit,publicID:"fixture",engineID:"engine",local:true))==nil)
            _=try multi.payload(content,route:ImageOptions.edit,publicID:"fixture",engineID:"engine",local:true)
        }
        var full=common
        for _ in 0..<32 {full.append(file)}
        let batch=try ImageOptions.multipart(full+end,contentType:contentType)
        precondition((batch["images"] as? [String])?.count==32)
        _=try multi.payload(batch,route:ImageOptions.edit,publicID:"fixture",engineID:"engine",local:true)
        func reject(_ data:Data,_ type:String?=nil) {
            precondition((try? ImageOptions.multipart(data,contentType:type ?? contentType))==nil)
        }
        reject(full+file+end)
        reject(common+file+end.dropLast(4))
        reject(common+file+end,contentType+"; boundary=another")
        reject(common+file+end,"multipart/form-data")
        reject(common+file+end,"multipart/form-data; boundary="+String(repeating:"x",count:71))
        reject(common+part("image",png,"x.png","image/png\r\nContent-Type: image/png")+end)
        for extra in [field("prompt","duplicate"),field("n","1"),field("url","file:///fake"),field("steps","2.0"),
                      field("strength","NaN"),field("strength","1e-1"),field("strength","0x1p-1"),part("image[]",png,"another.png")] {
            reject(common+file+extra+end)
        }
        for invalid in [Data(),part("image",png),part("image",png,"fake.jpg","image/jpeg"),
                        field("image","https://example.invalid/fake"),part("image",Data("/tmp/fake".utf8),"file.png"),
                        part("image",Data(repeating:0,count:ImageStore.maxInput+1),"large.png")] {
            reject(common+invalid+end)
        }
        print("Multipart PNG/JPEG edits, aliases, ordered references, limits and invalid fields OK")
    }

    static func checkH3(_ root:URL)throws {
        guard try root.resourceValues(forKeys:[.volumeSupportsSparseFilesKey]).volumeSupportsSparseFiles==true else{return}
        let folder=root.appendingPathComponent("Models/renamed")
        let bin=root.appendingPathComponent("Library/Application Support/Glimmer/Images/H3/python/bin")
        try fm.createDirectory(at:bin,withIntermediateDirectories:true)
        for name in ["python3","h3-image-mlx"] {
            let file=bin.appendingPathComponent(name)
            try Data("#!/bin/sh\nexit 1\n".utf8).write(to:file)
            try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:file.path)
        }
        // Sparse fixtures contain a safetensors header and no model weights.
        for (relative,size) in ImageCatalog.h3Files {
            let file=folder.appendingPathComponent(relative)
            try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
            let length=size-136
            let json="{\"layer\":{\"dtype\":\"U8\",\"shape\":[\(length)],\"data_offsets\":[0,\(length)]}}"
            let header=Data(json.padding(toLength:128,withPad:" ",startingAt:0).utf8)
            try (Data([128,0,0,0,0,0,0,0])+header).write(to:file)
            let handle=try FileHandle(forWritingTo:file)
            try handle.truncate(atOffset:UInt64(size))
            try handle.close()
        }
        let found=Catalog.files([],environment:[:],userHome:root,useIndex:false).filter(\.isH3Image)
        guard found.count==1,let model=found.first,let options=ImageOptions(model) else{throw Issue("H3 discovery failed")}
        precondition(model.title=="MiniMax H3-Image" && model.techniques==["MLX","W8A8","SAFETENSORS"])
        precondition(model.canEditImage && !model.requiresImage && !model.canSetStrength && model.defaultImageSteps==6)
        func accepts(_ steps:Int)->Bool {
            let body:Object=["model":model.name,"prompt":"A warm light","size":"2048x2048","steps":steps]
            return (try? options.payload(JSONSerialization.data(withJSONObject:body),route:ImageOptions.generate,publicID:model.name,engineID:model.name)) != nil
        }
        precondition(accepts(6) && !accepts(7) && !ImageOptions.validSize("2048x2048"))
        let script=folder.appendingPathComponent("vae/custom.py")
        try Data().write(to:script)
        precondition(ImageCatalog.inspect(folder,env:[:],user:root)==nil)
        try fm.removeItem(at:script)
        try fm.removeItem(at:folder.appendingPathComponent("tokenizer.json"))
        precondition(ImageCatalog.inspect(folder,env:[:],user:root)==nil)
        try fm.removeItem(at:folder)
    }

    @MainActor static func main() async throws {
        try checkMultipart()
        let root=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString,isDirectory:true)
        let domain="local.mooebing.glimmer.images."+UUID().uuidString
        let prefs=UserDefaults(suiteName:domain)!
        let m=Model(preferences:prefs)
        m.portHome=root
        m.imageHistoryRoot=root.appendingPathComponent("history")
        let sandbox=root.appendingPathComponent("models",isDirectory:true)
        try fm.createDirectory(at:sandbox,withIntermediateDirectories:true)
        defer {
            if let p=m.process,p.isRunning {p.terminate()}
            prefs.removePersistentDomain(forName:domain)
            try? fm.removeItem(at:root)
        }
        prefs.set(try freePort(23247,locked:true),forKey:"enginePort")
        try checkH3(root)
        // An explicit interpreter can outlive its dependencies after an upgrade.
        let venv=root.appendingPathComponent("项目 A/.venv")
        let python=venv.appendingPathComponent("bin/python3")
        try fm.createDirectory(at:python.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.createSymbolicLink(at:python,withDestinationURL:URL(fileURLWithPath:"/usr/bin/python3"))
        for package in ["diffusers","torch","transformers","PIL","safetensors"] {
            let dir=venv.appendingPathComponent("lib/python3.12/site-packages/"+package)
            try fm.createDirectory(at:dir,withIntermediateDirectories:true)
            try Data().write(to:dir.appendingPathComponent("__init__.py"))
        }
        let env=["GLIMMER_IMAGE_PYTHON":"/usr/bin/python3","UV_PROJECT_ENVIRONMENT":venv.path]
        precondition(ImageRuntime.find("diffusers",env:env,user:root)?.python.path==python.path)
        let webui=root.appendingPathComponent("stable-diffusion-webui")
        try fm.createDirectory(at:webui,withIntermediateDirectories:true)
        try fm.copyItem(at:venv,to:webui.appendingPathComponent("venv"))
        let fallback=webui.appendingPathComponent("venv/bin/python3")
        var probed=[String]()
        let solved=ImageRuntime.find("diffusers",env:env,user:root) { candidate in
            probed.append(candidate.path)
            return candidate.path==fallback.path
        }
        precondition(solved?.python.path==fallback.path && probed==[python.path,fallback.path])
        precondition(ImageRuntime.find("diffusers",env:env,user:root,compatible:{_ in false})==nil)
        // A copied uv script may reference another venv even when there is a Python next to it.
        try Data().write(to:venv.appendingPathComponent("pyvenv.cfg"))
        let tools=fallback.deletingLastPathComponent()
        let wrapper=tools.appendingPathComponent("mflux-generate-qwen-2.1")
        try Data("#!/bin/sh\n'''exec' \"\(python.path)\" \"$0\" \"$@\"\n' '''\n".utf8).write(to:wrapper)
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:wrapper.path)
        let copied=ImageRuntime.find("qwen21",env:["UV_TOOL_BIN_DIR":tools.path],user:root)
        precondition(copied?.command?.path==wrapper.path && copied?.python.path==python.path)
        try fm.removeItem(at:wrapper)
        try fm.removeItem(at:venv)
        precondition(ImageRuntime.find("diffusers",env:[:],user:root)?.python.path==webui.appendingPathComponent("venv/bin/python3").path)
        // The original MFLUX catalog had no imagePipeline field.
        let turbo=LocalModel(backend:.image,name:"Qwen-Image-2.1-Turbo-8bit",modelFormat:"MFLUX")
        let standard=LocalModel(backend:.image,name:"Qwen-Image-2.1",modelFormat:"MFLUX",imagePipeline:"qwen21")
        let h3=LocalModel(backend:.image,name:ImageCatalog.h3ID,capabilities:["文生图","图像编辑"],modelFormat:"MLX")
        m.apply(h3)
        precondition(m.imageSize=="2048x2048" && m.imageSteps==6)
        m.imageSize="1536x2048"
        m.apply(turbo)
        precondition(m.imageSize=="1536x1536")
        let reopened=Model(preferences:prefs)
        reopened.restoreSelection()
        precondition(reopened.imageSize=="1536x1536")
        reopened.apply(h3)
        precondition(reopened.imageSize=="1536x2048")
        let options=ImageOptions(h3,preferences:prefs)!
        func apiSize(_ explicit:String?)throws->String? {
            var body:Object=["model":h3.name,"prompt":"fixture"]
            body["size"]=explicit
            let data=try options.payload(body,route:ImageOptions.generate,publicID:h3.name,engineID:h3.name)
            return (try JSONSerialization.jsonObject(with:data) as? Object)?["size"] as? String
        }
        let explicit=try apiSize("1024x1024"),remembered=try apiSize(nil)
        precondition(explicit=="1024x1024" && remembered=="1536x2048")
        m.apply(nil)
        let legacy:Object=["size":"768x1024","steps":20,"strength":0.4]
        prefs.set(legacy,forKey:"imageOptions."+turbo.usageID)
        prefs.set(legacy,forKey:"imageOptions."+standard.usageID)
        m.apply(turbo)
        guard m.imageSteps==8 && m.imageSize=="768x1024" && m.imageStrength==0.4 else{throw Issue("Qwen Turbo settings migration failed")}
        precondition(prefs.dictionary(forKey:"imageOptions."+turbo.usageID)?["steps"] as? Int==8)
        m.imageSteps=20
        m.apply(standard)
        precondition(m.imageSteps==20)
        m.apply(turbo)
        precondition(m.imageSteps==20 && ImageOptions(turbo)?.steps==8)
        prefs.set(["steps":12],forKey:"imageOptions."+turbo.usageID)
        m.apply(nil)
        m.apply(turbo)
        precondition(m.imageSteps==12 && m.imageSize=="1536x1536")
        m.apply(nil)
        precondition(LocalModel(backend:.image,name:"Qwen-Image-2.1-Turbo",modelFormat:"MFLUX").title=="Qwen-Image-2.1-Turbo")
        precondition(LocalModel(backend:.image,name:"flux.2-klein-4b-4bit",modelFormat:"MFLUX").title=="FLUX.2-Klein 4B")
        let actual=CommandLine.arguments.count==3
        let folder:URL
        if actual {
            folder=URL(fileURLWithPath:CommandLine.arguments[1],isDirectory:true)
            m.portEnvironment=["GLIMMER_IMAGE_PYTHON":CommandLine.arguments[2]]
        }else{
            folder=sandbox
            let file=folder.appendingPathComponent("sd-test.safetensors")
            var objects=Object()
            for (n,name) in ["model.diffusion_model.layer","first_stage_model.layer","cond_stage_model.layer"].enumerated() {
                objects[name]=["dtype":"U8","shape":[40000000],"data_offsets":[40000000*n,40000000*(n+1)]] as Object
            }
            let header=try JSONSerialization.data(withJSONObject:objects)
            var length=UInt64(header.count).littleEndian
            let prefix=withUnsafeBytes(of:&length){Data($0)}
            try (prefix+header).write(to:file)
            let handle=try FileHandle(forWritingTo:file)
            try handle.truncate(atOffset:UInt64(8+header.count+120000000))
            try handle.close()
            let cli=root.appendingPathComponent("sd-cli")
            try fm.copyItem(at:URL(fileURLWithPath:"Resources/Icon.png"),to:root.appendingPathComponent("input.png"))
            try "#!/bin/sh\ncp \"$(dirname \"$0\")/input.png\" out.png\n".write(to:cli,atomically:true,encoding:.utf8)
            try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:cli.path)
            m.portEnvironment=["GLIMMER_SD_CLI":cli.path,"GLIMMER_IMAGE_PYTHON":"/usr/bin/python3"]
            let library=webui.appendingPathComponent("models/Stable-diffusion")
            try fm.createDirectory(at:library,withIntermediateDirectories:true)
            try fm.linkItem(at:file,to:library.appendingPathComponent("web-ui.safetensors"))
            let found=Catalog.files([],environment:m.portEnvironment,userHome:root,useIndex:false)
            precondition(found.contains{$0.name=="web-ui" && $0.isImage})
            // Hugging Face keeps the filename in the snapshot and links to an extensionless blob.
            let repo=root.appendingPathComponent("models--org--Example-SD")
            let blob=repo.appendingPathComponent("blobs/abcdef")
            let snapshot=repo.appendingPathComponent("snapshots/123/model.safetensors")
            try fm.createDirectory(at:blob.deletingLastPathComponent(),withIntermediateDirectories:true)
            try fm.createDirectory(at:snapshot.deletingLastPathComponent(),withIntermediateDirectories:true)
            try fm.linkItem(at:file,to:blob)
            try fm.createSymbolicLink(at:snapshot,withDestinationURL:blob)
            let cached=Catalog.files([repo.path,snapshot.path],defaults:false,environment:m.portEnvironment,userHome:root)
            precondition(cached.count==1 && cached[0].name=="Example-SD" && cached[0].matchesImageKey("org/examplesd"))
            let reopened=ImageCatalog.inspect(URL(fileURLWithPath:cached[0].path),env:m.portEnvironment,user:root)
            precondition(reopened?.0.id==cached[0].id && reopened?.1.kind=="sd")
            try fm.removeItem(at:blob)
            precondition(ImageCatalog.inspect(snapshot,env:m.portEnvironment,user:root)==nil)
        }
        let models=Catalog.files([folder.path],defaults:false,environment:m.portEnvironment,userHome:root,useIndex:false)
        guard models.count==1,let model=models.first,model.isImage,model.canSetStrength else{throw Issue("Image discovery failed \(models.map(\.name))")}
        m.models=models
        m.apply(model)
        m.imageSize="512x512"
        m.imageSteps=2
        m.imageStrength=0.6
        m.setSharing(true)
        func wait(_ what:String,_ done:()->Bool) async throws {
            for _ in 0..<1200 {
                if done() {return}
                if !m.error.isEmpty {break}
                try await Task.sleep(for:.milliseconds(25))
            }
            throw Issue("Failed \(what) \(m.error) \(m.shareError)")
        }
        func report()->UsageReport {UsageReport(m.usage.rows,period:2,selected:model,models:models)}
        m.start()
        try await wait("start"){m.phase == .ready && m.access != nil}
        guard let args=m.process?.arguments,let flag=args.firstIndex(of:"--port"),args[flag+1]=="0",
              let exclude=args.firstIndex(of:"--exclude-port"),args[exclude+1]==String(m.port)
        else {throw Issue("Image adapter must bind its own private port")}
        m.draft="x x x"
        m.send()
        await m.reply?.value
        guard let image=m.turns.last?["image"] else{throw Issue("No result \(m.error)")}
        let png=try Data(contentsOf:URL(fileURLWithPath:image))
        precondition(ImageStore.validInput(png))
        try await wait("usage"){report().local.images==1}
        let first=report().local
        precondition(first.calls==1 && (first.imageSeconds ?? 0)>0)
        if actual {
            precondition(first.input>0 && first.reported==1)
            if model.name=="Tiny SD3" {precondition(first.output==1024 && first.speed ?? 0 > 0)}
            if model.name=="Tiny Image" {precondition(first.output==0 && first.speed==nil)}
        }else{
            precondition(first.reported==0 && first.total==0 && first.speed==nil)
            let engine=m.process,endpoint=m.endpoint,share=m.access!.url
            let added=root.appendingPathComponent("added")
            try fm.createDirectory(at:added,withIntermediateDirectories:true)
            try fm.linkItem(at:URL(fileURLWithPath:model.path),to:added.appendingPathComponent("another.safetensors"))
            try fm.linkItem(at:URL(fileURLWithPath:model.path),to:root.appendingPathComponent("outside.safetensors"))
            m.folders=[added.path]
            precondition(!m.manageFolder(added.path) && m.folders==[added.path])
            m.generating=true
            m.scan(folder:added.path)
            precondition(!m.scanning)
            m.generating=false
            for _ in 0..<2 {
                m.scan(folder:added.path)
                precondition(m.scanning)
                try await wait("live folder"){!m.scanning}
                precondition(m.models.count==2 && m.models.last?.path.hasSuffix("/another.safetensors")==true)
                precondition(m.selected==model && m.phase == .ready && m.process===engine)
                precondition(m.endpoint==endpoint && m.access?.url==share && m.imageSize=="512x512" && m.imageSteps==2)
                precondition(report().total.calls==1 && m.turns.count==2)
            }
            let started=m.readySince
            m.folders.append(folder.path)
            var old=model
            old.modelName="obsolete"
            m.selected=old
            m.models[0]=old
            var changes=[String?]()
            let observer=m.$selected.dropFirst().sink {changes.append($0?.title)}
            defer {observer.cancel()}
            for busy in [false,true] {
                m.generating=busy
                let before=m.models
                m.scan()
                m.scan()
                precondition(m.scanning && m.models==before && m.selected==before.first{$0.id==model.id})
                try await wait("live refresh"){!m.scanning}
                precondition(m.models.contains{$0.path.hasSuffix("/another.safetensors")})
                precondition(m.models.filter{$0.id==model.id}==[model] && m.selected==model)
                precondition(m.phase == .ready && m.process===engine && m.readySince==started && m.generating==busy)
                precondition(m.endpoint==endpoint && m.access?.url==share && m.imageSize=="512x512" && m.imageSteps==2)
                precondition(report().total.calls==1 && m.turns.count==2)
                precondition(changes==[model.title],"Never clear or republish an unchanged selection")
                precondition(ModelLibrary(prefs).restore()?.selected==model)
            }
            m.generating=false
            print("Live folder and full refresh preserve the active session and update stale labels once")
        }
        print("Image input/output:",first.input,first.output,"speed:",first.speed ?? 0)
        m.imageInputs=[png]
        m.draft="x x"
        if !actual {
            m.imageInputs=[png,png]
            m.send()
            precondition(!m.generating && m.imageInputs.count==2 && m.turns.count==2 && m.notice != nil)
            m.imageInputs=[png]
        }
        m.send()
        await m.reply?.value
        guard m.turns.count==5,m.imageInputs.isEmpty else{throw Issue("Editing failed \(m.error)")}
        let originals=ImageStore.sources(m.turns[2]["references"]!)
        let originalCopy=try Data(contentsOf:originals[0])
        precondition(originals.count==1 && originalCopy==png && m.turns[2]["role"]=="user")
        precondition(m.turns[3]==["role":"user","content":"x x"] && m.turns[4]["image"] != nil)
        try await wait("edit"){report().local.images==2}
        m.setUnifiedAccess(true)
        try await wait("Glimmer One"){m.oneSharing.access != nil}
        let key=await m.shareKeyForCopy(one:true)!
        let shared=m.oneSharing.access!.url
        let body:Object=["model":LANAccess.alias,"size":"512x512","steps":2,"prompt":"x x x"]
        func post(_ expected:Int,_ path:String,_ payload:Object,lan:Bool=false,authorized:Bool=true)async throws {
            var req=try m.request(path,payload,at:lan ? shared:m.localAPIURL)
            if lan,authorized {req.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")}
            let (data,response)=try await m.session.data(for:req)
            let code=(response as? HTTPURLResponse)?.statusCode
            guard code==expected else{throw Issue("Expected \(expected) got \(code ?? -1) \(path)")}
            if expected==200 {precondition(ImageResult(data,elapsed:0)?.usage.images==1)}
        }
        let route="/images/generations"
        m.testIdleDelay = .milliseconds(200)
        m.setIdleEnabled(true)
        try await wait("sleep"){m.sleeping && m.process==nil}
        m.testIdleDelay = .seconds(30)
        try await post(401,route,body,lan:true,authorized:false)
        try await post(404,"/chat/completions",body)
        try await post(400,route,["model":model.name,"prompt":"x"])
        try await post(400,route,["model":LANAccess.alias,"prompt":"x","steps":true])
        try await post(400,"/images/edits",["model":LANAccess.alias,"prompt":"x","image":"file:///invalid"],lan:true)
        precondition(m.sleeping && m.process==nil)
        try await post(200,route,body,lan:true)
        precondition(!m.sleeping && m.process?.isRunning==true)
        try await wait("network usage"){report().lan.images==1}
        precondition(report().total.calls==3 && report().total.images==3 && report().total.total>=first.total*2 && m.turns.count==5)
        precondition(report().total.pictureOnly == !actual)
        precondition(UsageCount(calls:3,images:3,imageSeconds:15).pictureSpeed==0.2)
        let simulated:Object=["data":[["b64_json":png.base64EncodedString()]],
            "usage":["prompt_tokens":7,"completion_tokens":4096,"estimated":true,"generation_seconds":8] as Object]
        let output=ImageResult(try JSONSerialization.data(withJSONObject:simulated),elapsed:12)!.usage
        precondition(output.speed==512 && output.total==4103 && output.estimatedImageTokens==true && output.estimated==true)
        var mixed=first
        for fields in [["prompt_tokens":7],["completion_tokens":16],["total_tokens":12]] {
            let reply=simulated.merging(["usage":fields.merging(["generation_seconds":5]){_,new in new}]){_,new in new}
            let count=ImageResult(try JSONSerialization.data(withJSONObject:reply),elapsed:15)!.usage
            precondition(!count.pictureOnly && count.reported==1 && count.total==fields.values.first)
            precondition(count.seconds==(fields["completion_tokens"]==nil ? 0:5))
            mixed.add(count)
        }
        precondition(!mixed.pictureOnly && mixed.total==first.total+35 && mixed.seconds==first.seconds+5)
        let store=m.imageStore(model)
        let interrupted=store.workRoot.appendingPathComponent("glimmer-image-\(m.process!.processIdentifier)-unfinished")
        try fm.createDirectory(at:interrupted,withIntermediateDirectories:true)
        try png.write(to:interrupted.appendingPathComponent("out.png"))
        if !actual {m.scan();precondition(m.scanning)}
        m.stop()
        precondition(!m.scanning)
        try await wait("stop"){m.phase == .off && m.process==nil}
        precondition(!fm.fileExists(atPath:interrupted.path))
        m.apply(nil)
        precondition(m.turns.isEmpty)
        m.apply(model)
        precondition(m.turns.count==5 && m.imageSteps==2 && m.imageSize=="512x512" && m.imageStrength==0.6)
        let next=Model()
        next.imageHistoryRoot=m.imageHistoryRoot
        next.apply(model)
        precondition(next.turns.isEmpty && !next.hasChatContent && next.chatSession != m.chatSession)
        let other=m.imageStore(LocalModel(backend:.image,name:"Another"))
        let otherPath=try other.result(png)["image"]!
        if !actual {
            m.turns+=(1...95).map{["role":"assistant","content":String($0)]}
            precondition(m.turns.count==100)
            let full=m.turns
            m.start()
            try await wait("restart"){m.phase == .ready}
            m.imageInputs=[png]
            m.draft="cancel"
            m.send()
            m.reply?.cancel()
            await m.reply?.value
            precondition(m.turns==full && m.draft=="cancel" && m.imageInputs==[png])
            m.send()
            m.draft="next prompt"
            m.reply?.cancel()
            await m.reply?.value
            guard m.turns==full,m.draft=="next prompt",m.imageInputs.isEmpty else{
                throw Issue("Cancelled reference leaked into the next prompt")
            }
            m.imageInputs=[png]
            m.draft="new"
            m.send()
            m.draft="after success"
            await m.reply?.value
            precondition(m.draft=="after success" && m.imageInputs.isEmpty)
            m.draft=""
            precondition(m.turns.count==100 && m.turns.first==full[3] && m.turns[98]["content"]=="new")
            precondition(!fm.fileExists(atPath:image) && !fm.fileExists(atPath:originals[0].path))
            try await wait("trim usage"){report().total.calls==4}
            m.stop()
            try await wait("stop after trimming"){m.phase == .off}
        }
        let savedCalls=report().total.calls
        let exported=root.appendingPathComponent("export.png")
        try png.write(to:exported)
        let live=store.workRoot.appendingPathComponent("glimmer-image-\(getpid())-active")
        let stale=store.workRoot.appendingPathComponent("glimmer-image-2147483647-stale")
        for dir in [live,stale] {
            try fm.createDirectory(at:dir,withIntermediateDirectories:true)
            try png.write(to:dir.appendingPathComponent("source.png"))
            try Data("prompt".utf8).write(to:dir.appendingPathComponent("request.json"))
        }
        ImageStore.removeAbandonedWork(in:m.imageHistoryRoot)
        precondition(!fm.fileExists(atPath:stale.path) && fm.fileExists(atPath:live.path))
        try png.write(to:store.directory.appendingPathComponent("orphan.png"))
        m.draft="discard this";m.imageInputs=[png]
        m.generating=true
        m.clearChat()
        precondition(!m.turns.isEmpty && m.imageInputs==[png] && !m.draft.isEmpty)
        m.generating=false
        m.clearChat()
        precondition(m.turns.isEmpty && !m.hasChatContent && m.reply==nil && report().total.calls==savedCalls)
        precondition(!fm.fileExists(atPath:store.directory.path) && !fm.fileExists(atPath:stale.path))
        precondition(fm.fileExists(atPath:live.appendingPathComponent("source.png").path))
        precondition(fm.fileExists(atPath:otherPath) && fm.fileExists(atPath:exported.path))
        try fm.removeItem(at:live)
        // An aborted first request removes only its own copies, including the empty
        // session folder. A prior result in the same folder must survive rollback.
        for _ in 0..<50 {
            let group=try store.references([png,png])
            let output=try store.result(png)
            store.discard(group)
            precondition(store.hasResidualFiles && fm.fileExists(atPath:output["image"]!))
            store.discard(output)
            precondition(!store.hasResidualFiles)
        }
        precondition(fm.fileExists(atPath:otherPath) && fm.fileExists(atPath:exported.path))
        print("50 reference/result rollbacks left no empty session or stale copies")
        try fm.createDirectory(at:store.legacyDirectory,withIntermediateDirectories:true)
        try png.write(to:store.legacyDirectory.appendingPathComponent("lost-index.png"))
        m.apply(nil);m.apply(model)
        precondition(m.turns.isEmpty && m.draft.isEmpty && m.hasChatContent)
        m.clearChat()
        precondition(!m.hasChatContent && !fm.fileExists(atPath:store.workRoot.path))
        precondition(!fm.fileExists(atPath:store.legacyDirectory.path))
        try fm.createSymbolicLink(at:store.workRoot,withDestinationURL:other.directory)
        m.draft="retry"
        m.clearChat()
        precondition(m.draft=="retry" && fm.fileExists(atPath:otherPath))
        try fm.removeItem(at:store.workRoot)
        m.clearChat()
        precondition(!m.hasChatContent)
        let parent=m.chatSession.deletingLastPathComponent()
        let staleSession=parent.appendingPathComponent("2147483647-"+UUID().uuidString)
        try fm.createDirectory(at:staleSession,withIntermediateDirectories:true)
        ImageStore.removeAbandonedSessions(in:parent)
        precondition(!fm.fileExists(atPath:staleSession.path) && fm.fileExists(atPath:otherPath))
        if !actual {
            let qwen=root.appendingPathComponent("Qwen-Image-2.1-Turbo")
            for name in ["processor","transformer","vae","text_encoder"] {
                let dir=qwen.appendingPathComponent(name)
                try fm.createDirectory(at:dir,withIntermediateDirectories:true)
                if name=="processor" {try Data("{}".utf8).write(to:dir.appendingPathComponent("tokenizer.json"))}
                else {try fm.linkItem(at:URL(fileURLWithPath:model.path),to:dir.appendingPathComponent("model.safetensors"))}
            }
            let cli=root.appendingPathComponent("mflux-generate-qwen-2.1")
            try """
            #!/bin/sh
            set -eu
            test -s source-10.png
            test ! -f source-11.png
            cp source.png out.png
            """.write(to:cli,atomically:true,encoding:.utf8)
            try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:cli.path)
            try fm.linkItem(at:cli,to:URL(fileURLWithPath:cli.path+"-edit"))
            m.portEnvironment["UV_TOOL_BIN_DIR"]=root.path
            let stale=root.appendingPathComponent(".venvs/stale/bin")
            try fm.createDirectory(at:stale,withIntermediateDirectories:true)
            let launcher=stale.appendingPathComponent(cli.lastPathComponent)
            try Data("#!/bin/sh\n'''exec' \"/missing/env A/bin/python3\" \"$0\" \"$@\"\n' '''\n".utf8).write(to:launcher)
            try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:launcher.path)
            m.portEnvironment["VIRTUAL_ENV"]=stale.deletingLastPathComponent().path
            precondition(ImageRuntime.find("qwen21-turbo",env:m.portEnvironment,user:root)?.command==cli)
            try Data(#"{"quantization":{"bits":4}}"#.utf8).write(to:qwen.appendingPathComponent("text_encoder/config.json"))
            let original=ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root)!.0
            precondition(!original.techniques.contains("4BIT"))
            try Data(#"{"quantization":{"bits":8}}"#.utf8).write(to:qwen.appendingPathComponent("transformer/config.json"))
            let detected=ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root)!.0
            precondition(detected.techniques.contains("8BIT") && !detected.techniques.contains("4BIT"))
            precondition(detected.id==original.id && detected.title==original.title && detected.capabilities==original.capabilities)
            let folder=qwen.appendingPathComponent("vae")
            let weight=folder.appendingPathComponent("model.safetensors")
            let first=folder.appendingPathComponent("model-00001-of-00002.safetensors")
            let last=folder.appendingPathComponent("model-00002-of-00002.safetensors")
            try fm.moveItem(at:weight,to:first)
            precondition(ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root)==nil)
            try fm.linkItem(at:first,to:last)
            precondition(ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root)==nil,"重复分卷不能补齐缺失的张量")
            try fm.removeItem(at:last)
            let shardHeader=Data(#"{"decoder.bias":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#.utf8)
            let shardPrefix=withUnsafeBytes(of:UInt64(shardHeader.count).littleEndian){Data($0)}
            try (shardPrefix+shardHeader+Data([1])).write(to:last)
            precondition(ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root) != nil)
            try fm.removeItem(at:last)
            try fm.moveItem(at:first,to:weight)
            let index=folder.appendingPathComponent("model.safetensors.index.json")
            try Data(#"{"weight_map":{"missing":"model.safetensors"}}"#.utf8).write(to:index)
            precondition(ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root)==nil)
            try fm.removeItem(at:index)
            guard let (multi,_)=ImageCatalog.inspect(qwen,env:m.portEnvironment,user:root),multi.referenceLimit==10 else{
                throw Issue("Qwen multi-reference discovery failed")
            }
            m.setSharing(false)
            m.apply(multi)
            m.start()
            try await wait("multi-reference start"){m.phase == .ready}
            m.imageInputs=[png,png]
            m.draft="engine failure"
            m.send()
            await m.reply?.value
            precondition(!m.error.isEmpty && m.turns.isEmpty && !m.imageStore(multi).hasResidualFiles)
            precondition(m.draft=="engine failure" && m.imageInputs.count==2)
            m.send()
            m.draft="new prompt after engine failure"
            await m.reply?.value
            precondition(!m.error.isEmpty && m.turns.isEmpty && !m.imageStore(multi).hasResidualFiles)
            precondition(m.draft=="new prompt after engine failure" && m.imageInputs.isEmpty)
            m.imageInputs=Array(repeating:png,count:10)
            m.draft="one result"
            m.send()
            await m.reply?.value
            guard m.turns.count==3,let group=m.turns.first?["references"],ImageStore.sources(group).count==10,
                  m.turns[1]["content"]=="one result",m.turns[2]["image"] != nil else{throw Issue("Multi-image edit failed \(m.error)")}
            let history=m.turns
            m.imageInputs=[png,png]
            m.draft="engine failure"
            m.send()
            await m.reply?.value
            precondition(!m.error.isEmpty && m.turns==history && m.draft=="engine failure" && m.imageInputs.count==2)
            let files=try fm.contentsOfDirectory(atPath:m.imageStore(multi).directory.path)
            precondition(files.count==11 && !files.contains("history.json"))
            m.error=""
            m.stop()
            try await wait("multi-reference stop"){m.phase == .off}
            m.apply(model)
            precondition(m.imageInputs.isEmpty && m.turns.isEmpty)
            m.apply(multi)
            precondition(m.imageInputs.count==2 && m.turns==history)
            print("10 ordered references, one description, one result and failed edit rollback passed")
        }
        m.cleanChatSession()
        precondition(!fm.fileExists(atPath:m.chatSession.path) && fm.fileExists(atPath:exported.path))
        print("Image discovery, launch, local + authenticated LAN, edits, session history, usage and stop passed")
    }
}
