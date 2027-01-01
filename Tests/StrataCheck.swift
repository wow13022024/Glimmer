import Foundation

@main struct StrataTests {
    @MainActor static func main() async throws {
        let home=fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("Glimmer 模型 "+UUID().uuidString)
        let domain="local.mooebing.glimmer.test."+UUID().uuidString
        let defaults=UserDefaults(suiteName:domain)!
        let app=Model(preferences:defaults)
        app.portHome=home
        defaults.set(try freePort(21601),forKey:"enginePort")
        defer {
            if let process=app.process,process.isRunning {process.terminate()}
            defaults.removePersistentDomain(forName:domain)
            try? fm.removeItem(at:home)
        }
        func write(_ file:URL,_ text:String,executable:Bool=false)throws {
            try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
            try Data(text.utf8).write(to:file)
            if executable {try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:file.path)}
        }
        func save(_ file:URL,_ config:Object)throws {
            try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
            try JSONSerialization.data(withJSONObject:config,options:.sortedKeys).write(to:file)
        }
        func check(_ valid:Bool,_ detail:String)throws {
            if !valid {throw Issue("Strata: "+detail)}
        }
        func wait(_ condition:()->Bool,allowError:Bool=false) async throws {
            for _ in 0..<300 {
                if !allowError && !app.error.isEmpty {throw Issue(app.error)}
                if condition(){return}
                try await Task.sleep(for:.milliseconds(50))
            }
            throw Issue("Strata test timed out at \(app.phase) \(app.error)")
        }

        let slug="qwen4-35b-a3b-ud-q4_k_xl"
        let root=home.appendingPathComponent(".local/share/strata")
        let components=root.appendingPathComponent("components")
        let cwd=components.appendingPathComponent("control/0.1.85")
        let engine=components.appendingPathComponent("shapes/q4_lite/engine/0.1.85-macos-arm64-metal")
        let manifest=engine.appendingPathComponent("engine-component.json")
        let info:Object=["id":"strata-q4-lite","entrypoint":"strata","platform":"macos-arm64","backend":"metal"]
        try save(manifest,info)
        try write(engine.appendingPathComponent("strata"),"#!/bin/sh\nexit 1\n",executable:true)
        try save(components.appendingPathComponent("control/active.json"),["folder":"0.1.85"])
        try write(cwd.appendingPathComponent("python/bin/python3"),"#!/bin/sh\nexec /usr/bin/python3 -B \"$@\"\n",executable:true)
        try write(cwd.appendingPathComponent("serve/__init__.py"),"")
        let server=URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("strata.py")
        try fm.copyItem(at:server,to:cwd.appendingPathComponent("serve/server.py"))
        let prepared=root.appendingPathComponent("Strata-data/models/qwen4-35b-a3b/prepared/UD-Q4_K_XL")
        let trunk=prepared.appendingPathComponent("trunk40.gguf")
        let profile=prepared.appendingPathComponent("expert-profile-40x256.bin")
        let shard=root.appendingPathComponent("Strata-data/models/UD-Q4_K_XL_dl/UD-Q4_K_XL/Qwen4-35B-A3B-UD-Q4_K_XL-00002-of-00002.gguf")
        let pack=root.appendingPathComponent("Strata-data/packs/"+slug)
        let tokenizer=pack.appendingPathComponent("tokenizer")
        let original=root.appendingPathComponent("install/strata-"+slug+".json")
        // Deliberately parseable as standalone GGUF files. Neither is a standalone model.
        func field(_ n:Int,_ count:Int=8)->String {String(UnicodeScalar(n)!)+String(repeating:"\0",count:count-1)}
        let header="GGUF"+field(3,4)+field(1)
        let arch=field(20)+"general.architecture"+field(8,4)+field(5)+"qwen4"
        let gguf=header+field(1)+arch+String(repeating:"\0",count:64)
        func quantized(_ type:Int)->String {
            let meta=header+field(2)+arch+field(17)+"general.file_type"+field(4,4)+field(type,4)
            return meta+String(repeating:"\0",count:192-meta.utf8.count)
        }
        try write(trunk,gguf)
        try write(shard,gguf)
        try write(profile,"profile")
        try write(pack.appendingPathComponent("native_experts.txt"),"experts")
        for token in ["vocab.json","token_type.json","merges.txt"] {try write(tokenizer.appendingPathComponent(token),"{}")}
        let args=["--pack",pack.path,"--native",trunk.path,"--native-dense-gguf",trunk.path,
                  "--ple-gguf",shard.path,"--expert-profile",profile.path,"--expert-cache","auto",
                  "--prefill","4096","--kv","int8","--max-context","131072","--kv-resident","16384"]
        var cfg:Object=["model_name":slug,"arch":"qwen4exp_q4_lite","backend":"metal","port":8080,
                        "exe":"component:strata-q4-lite","cwd":cwd.path,"tokenizer":tokenizer.path,
                        "args":args,"log":root.appendingPathComponent("logs/strata.log").path]
        try save(original,cfg)
        func files(_ folder:URL?=nil)->[LocalModel] {
            Catalog.files(folder.map{[$0.path]} ?? [],defaults:folder==nil,environment:app.portEnvironment,userHome:home,useIndex:false)
        }
        let found=files()
        guard found.count==1,let item=found.first,item.backend == .strata,item.name==slug else {
            throw Issue("Expected one managed Strata model, found \(found.map(\.name))")
        }
        try check(item.title=="Qwen4 35B-A3B" && item.badges.contains("UD-Q4_K_XL") && item.contexts.last==128,"name, quantization or context")
        try check(files(root).map(\.id)==[item.id] && files(prepared).map(\.id)==[item.id],"custom folder and trunk alias")
        do {
            let reader=engine.appendingPathComponent("strata-vision")
            let projector=prepared.appendingPathComponent("mmproj-Qwen4.gguf")
            try write(reader,"#!/bin/sh\nexit 1\n",executable:true)
            try write(projector,gguf)
            func visual(_ mm:URL)throws->Bool {
                var profile=cfg
                profile["vision"]=["exe":reader.path,"model":trunk.path,"mmproj":mm.path]
                try save(original,profile)
                guard let model=files().first(where:{$0.id==item.id}) else{throw Issue("missing text fallback")}
                return model.capabilityLabels.contains("视觉")
            }
            try check(try visual(projector),"valid Strata visual component missing")
            try check(try !visual(trunk),"main weight reused as projector")
            try write(projector,"partial")
            try check(try !visual(projector),"incomplete projector advertised")
            try fm.removeItem(at:projector)
            try check(try !visual(projector),"missing projector advertised")
            try save(original,cfg)
        }
        let variant="qwen4-35b-a3b-abliterated-ud-q4-k-xl"
        try save(original,cfg.merging(["model_name":variant]){_,v in v})
        let changed=files().first
        try check(changed?.name==variant && changed?.id != item.id && changed?.title==item.title && changed?.notes==item.notes &&
                  changed?.badges==["Strata","UD-Q4_K_XL","ABLITERATED"],"variant identity or badges")
        try save(original,cfg.merging(["model_name":"qwen4-35b-a3b-q4_k_m_instruct"]){_,v in v})
        let instruct=files().first
        try check(instruct?.title=="Qwen4 35B-A3B-Instruct" && instruct?.badges==["Strata","Q4_K_M"],"variant swallowed by quantization")
        do {
            let name="qwen4-35b-a3b"
            var plain=cfg
            plain["model_name"]=name
            try save(original,plain)
            try check(files().first?.badges==["Strata","UD-Q4_K_XL"],"missing prepared weight tag")
            plain["installer"]=["quant":"iq3-xxs"]
            try save(original,plain)
            try check(files().first?.badges==["Strata","IQ3_XXS"],"missing installer quant")
            let neutral=prepared.deletingLastPathComponent().appendingPathComponent("default/trunk40.gguf")
            try write(neutral,quantized(15))
            try write(shard,quantized(7))
            plain["installer"]=["quant":"unknown"]
            plain["args"]=args.map{$0==trunk.path ? neutral.path:$0}
            try save(original,plain)
            let primary=files().first{$0.name==name}
            try check(primary?.badges==["Strata","Q4_K_M"] && primary?.title=="Qwen4 35B-A3B","wrong primary GGUF precision")
            try write(neutral,gguf)
            try check(files().first{$0.name==name}?.badges==["Strata"],"inferred from PLE or KV instead of primary")
            try fm.removeItem(at:neutral.deletingLastPathComponent())
            try write(shard,gguf)
        }
        try save(original,cfg)
        do {
            // Updates can remove both the old Control and its bundled expert profile.
            let previous=components.appendingPathComponent("control/0.1.2")
            let bundled=cwd.appendingPathComponent("data/expert-profile.bin")
            let pointer=components.appendingPathComponent("control/active.json")
            try write(bundled,"profile")
            try save(pointer,["folder":"0.1.2"])
            var old=cfg
            old["cwd"]=previous.path
            old["args"]=args.map{$0==profile.path ? previous.appendingPathComponent("data/expert-profile.bin").path:$0}
            try save(original,old)
            let saved=try Data(contentsOf:original)
            guard let plan=StrataProfile.catalog(environment:app.portEnvironment,userHome:home)[trunk.path] ?? nil
            else{throw Issue("Lost Strata model after Control update")}
            let temp=home.appendingPathComponent("launch")
            try fm.createDirectory(at:temp,withIntermediateDirectories:true)
            let launch=try plan.prepare(port:19350,context:8192,directory:temp,apiKey:"test",environment:[:])
            let copy=dict(temp.appendingPathComponent("model.json"))?["args"] as? [String]
            try check(launch.cwd.path==cwd.path && copy?.contains(bundled.path)==true,"Control profile not repointed")
            try check(try Data(contentsOf:original)==saved,"Control update modified original profile")
            old["args"]=args.map{$0==profile.path ? home.appendingPathComponent("custom/data/expert-profile.bin").path:$0}
            try save(original,old)
            try check(files().isEmpty,"replaced missing custom profile with bundled expert profile")
            try save(original,cfg)
            try save(pointer,["folder":"0.1.85"])
            print("Strata Control version fallback and in-memory expert profile resolution OK")
        }
        // Never borrow a user's existing Qwen service during a test.
        let name="glimmer-"+UUID().uuidString.lowercased()+"-"+slug
        cfg["model_name"]=name
        try save(original,cfg)
        app.models=files()
        guard let selected=app.models.first(where:{$0.name==name}) else {throw Issue("Fixture disappeared after rename")}
        app.select(selected)
        app.context=8
        let started=cwd.appendingPathComponent("started")
        func reject() async throws {
            app.start()
            try await wait({app.phase == .off},allowError:true)
            try check(!app.error.isEmpty && app.process==nil && regularSize(started)==nil && files().isEmpty,"stale configuration accepted")
        }
        try fm.removeItem(at:profile)
        try await reject()
        try write(profile,"profile")
        try fm.removeItem(at:shard)
        try await reject()
        try write(shard,gguf)
        let flag=home.appendingPathComponent("unexpected")
        let unsafe=home.appendingPathComponent("other-program")
        try write(unsafe,"#!/bin/sh\ntouch '\(flag.path)'\n",executable:true)
        cfg["exe"]=unsafe.path
        try save(original,cfg)
        try await reject()
        cfg["exe"]="component:strata-q4-lite"
        cfg["args"]=args+["-x","unexpected"]
        try save(original,cfg)
        try await reject()
        cfg["args"]=args
        try save(original,cfg)
        var invalid=info
        invalid["entrypoint"]=unsafe.path
        try save(manifest,invalid)
        try await reject()
        try check(regularSize(flag)==nil,"untrusted executable ran")
        try save(manifest,info)
        print("Strata prepared weights, matching by folder, stale file and engine rejection OK")

        let ling=components.appendingPathComponent("shapes/ling32/engine/0.1.85-macos-arm64-metal")
        let engineName="strata-ling32"
        try write(ling.appendingPathComponent(engineName),"#!/bin/sh\nexit 1\n",executable:true)
        try save(ling.appendingPathComponent("engine-component.json"),
                 ["id":engineName,"entrypoint":engineName,"platform":"macos-arm64","backend":"metal"])
        let registry=home.appendingPathComponent("历史 安装")
        let weight=home.appendingPathComponent("另一块盘/主模型.strata")
        try fm.createDirectory(at:weight.deletingLastPathComponent(),withIntermediateDirectories:true)
        var native=Data(repeating:0,count:4096+64)
        native.replaceSubrange(0..<8,with:"STRATA\0\u{1}".utf8)
        native[17]=16 // 4096-byte page, 64-byte first section
        native[24]=64
        for i in 0..<6 {native[16+64*i+48]=UInt8(i)}
        try native.write(to:weight)
        var extra=cfg
        extra["model_name"]="ling-3.2-air"
        extra["arch"]="ling32"
        extra["exe"]="component:"+engineName
        extra["args"]=["--model",weight.path,"--ctx","65536","--chunk","4096"]
        try save(registry.appendingPathComponent("strata-ling.json"),extra)
        try save(registry.appendingPathComponent("strata-copy.json"),extra)
        app.portEnvironment["STRATA_INSTALL_DIR"]=registry.path
        let matches=files().filter{$0.name=="ling-3.2-air"}
        try check(matches.count==1 && matches.first?.maxContext==65536,"native model aliases or context")
        let settings=home.appendingPathComponent("settings.json")
        try save(settings,["installs":[NSNull(),registry.path] as [Any]])
        app.portEnvironment["STRATA_INSTALL_DIR"]=nil
        app.portEnvironment["STRATA_SETTINGS_FILE"]=settings.path
        try check(files().filter{$0.name=="ling-3.2-air"}.count==1,"invalid registry entry masked valid ones")
        app.portEnvironment["STRATA_SETTINGS_FILE"]=nil
        app.portEnvironment["STRATA_INSTALL_DIR"]=registry.path
        try native.prefix(4096).write(to:weight)
        try check(!files().contains{$0.name=="ling-3.2-air"},"truncated native section")
        app.portEnvironment["STRATA_INSTALL_DIR"]=nil
        print("Strata native layout, duplicate custom registrations and truncated section rejection OK")

        // A Mac may have the ordinary Metal engine without the optional HY4 GGUF server.
        do {
            let hy=home.appendingPathComponent("HY4.1")
            let first=hy.appendingPathComponent("Hy4.1-flash-IQ2_CH-00001-of-00002.gguf")
            let second=hy.appendingPathComponent("Hy4.1-flash-IQ2_CH-00002-of-00002.gguf")
            let vision=hy.appendingPathComponent("mmproj-Hy4.1-flash-bf16.gguf")
            for weight in [first,second,vision] {try write(weight,gguf)}
            let hyPack=hy.appendingPathComponent("pack")
            for part in ["index.txt","dense.bin","native_experts.txt","engram_token_map.bin","tokenizer/tokenizer.json",
                         "tokenizer/chat_template.jinja","tokenizer/merges.txt","tokenizer/vocab.json","tokenizer/token_type.json"] {
                try write(hyPack.appendingPathComponent(part),"{}")
            }
            let package=components.appendingPathComponent("engine/metal")
            let engine=package.appendingPathComponent("strata")
            try save(package.appendingPathComponent("engine-component.json"),
                     ["id":"strata-engine","entrypoint":"strata","platform":"macos-arm64","backend":"metal","version":"0.1.85"])
            try write(engine,"STRATA_METAL_ARENA_GB",executable:true)
            let args=["--native",first.path,"--pack",hyPack.path,"--context","32768","--prefill-chunk","4096",
                      "--serve","--vision-shard",vision.path,"--mtp","--draft-tokens","2"]
            let config=hy.appendingPathComponent("install/strata-hy4.json")
            try save(config,["model_name":"hy4-flash-iq2_ch","arch":"hy4-flash","backend":"metal","args":args,
                             "exe":"component:strata-engine","tokenizer":hyPack.appendingPathComponent("tokenizer").path])
            app.portEnvironment["STRATA_INSTALL_DIR"]=config.deletingLastPathComponent().path
            defer {app.portEnvironment["STRATA_INSTALL_DIR"]=nil}
            try check(files(hy).isEmpty,"HY4 GGUF accepted by an engine without support")
            try write(engine,"STRATA_METAL_ARENA_GB\nhy4-flash requires a hy_v4_flash mmproj GGUF",executable:true)
            let rows=files(hy)
            try check(rows.count==1 && rows[0].backend == .strata && rows[0].maxContext==32768 &&
                      rows[0].capabilities?.contains("视觉")==true,"HY4.1 Metal GGUF profile or companions")
            let old=components.appendingPathComponent("engine/older")
            try save(old.appendingPathComponent("engine-component.json"),
                     ["id":"strata-engine","entrypoint":"strata","platform":"macos-arm64","backend":"metal","version":"0.1.0"])
            try write(old.appendingPathComponent("strata"),"ordinary engine",executable:true)
            let state=components.appendingPathComponent(".updates/state.json")
            try check(files(hy).count==1,"unused old component blocked active Metal engine")
            try save(state,["engine":["pinned":"older"]])
            try check(files(hy).isEmpty,"ignored pinned engine without HY4 support")
            try fm.removeItem(at:state)
            try fm.removeItem(at:second)
            try check(files(hy).isEmpty,"HY4.1 GGUF missing the Engram shard")
            print("Strata HY4.1 Metal support, rollback pin and missing shard OK")
        }
        do {
            let library=home.appendingPathComponent("Flash Next")
            let parts=(1...4).map{library.appendingPathComponent("Qwen3.8-Flash-Next-0000\($0)-of-00004.gguf")}
            for part in parts {try write(part,gguf)}
            let mtp=library.appendingPathComponent("mtp/rt")
            for file in ["dense.bin","experts.bin"] {try write(mtp.appendingPathComponent(file),"data")}
            let config=library.appendingPathComponent("install/strata-flash.json")
            let args=["--native",parts[0].path,"--pack",pack.path,"--expert-profile",profile.path,
                      "--max-context","32768","--mtp",mtp.path,"--resident-experts"]
            try save(config,["model_name":"qwen3.8-flash-next","backend":"metal","args":args,
                             "exe":"component:strata-engine","tokenizer":tokenizer.path])
            app.portEnvironment["STRATA_INSTALL_DIR"]=config.deletingLastPathComponent().path
            defer {app.portEnvironment["STRATA_INSTALL_DIR"]=nil}
            try check(files(library).map(\.name)==["qwen3.8-flash-next"],"four-shard Flash-Next discovery")
            try fm.removeItem(at:parts[2])
            try check(files(library).isEmpty,"partial four-shard model accepted")
            print("Strata four-volume Flash-Next discovery and missing shard OK")
        }

        var compact=cfg
        compact["model_name"]="qwen4-35b-a3b-compact"
        try save(original,compact)
        let key="qwen4exp.strata_experts"
        var converted=Data((header+field(2)+arch+field(key.utf8.count)+key+field(8,4)).utf8)
        withUnsafeBytes(of:UInt64(weight.path.utf8.count).littleEndian){converted.append(contentsOf:$0)}
        converted.append(contentsOf:weight.path.utf8)
        converted.append(Data(repeating:0,count:64))
        try converted.write(to:trunk)
        try native.write(to:weight)
        try check(files().map(\.name)==["qwen4-35b-a3b-compact"],"converted Compact model not found")
        try fm.removeItem(at:weight)
        try check(files().isEmpty,"missing Compact experts ignored")
        try write(trunk,gguf)

        let mtp=prepared.appendingPathComponent("mtp")
        let rt=mtp.appendingPathComponent("rt")
        try fm.createDirectory(at:rt,withIntermediateDirectories:true)
        try write(mtp.appendingPathComponent("mtp-q2_0.gguf"),gguf)
        try native.write(to:weight)
        try write(mtp.appendingPathComponent("mtp-source.txt"),weight.path+"\n")
        cfg["qwen4_mtp"]=rt.path
        cfg["qwen4_mtp_mode"]="on"
        try save(original,cfg)
        let withDraft=files()
        try check(withDraft.map(\.name)==[name] && withDraft.first?.badges.contains("MTP")==true,"missing verified MTP or extra companion")
        try fm.removeItem(at:weight)
        try await reject()
        cfg["qwen4_mtp_mode"]="auto"
        try save(original,cfg)
        let withoutDraft=files()
        try check(withoutDraft.map(\.name)==[name] && withoutDraft.first?.badges.contains("MTP")==false,"optional missing MTP retained")

        // Relocate the installation registry and the component store separately.
        let library=home.appendingPathComponent("我的 数据")
        let relocated=library.appendingPathComponent("install/strata-"+slug+".json")
        try fm.createDirectory(at:relocated.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.moveItem(at:original,to:relocated)
        app.portEnvironment["STRATA_DATA_DIR"]=library.path
        try check(files().map(\.name)==[name],"moved data with default components")
        let custom=home.appendingPathComponent("运行 组件")
        app.portEnvironment["STRATA_COMPONENTS_DIR"]=custom.path
        try check(files().isEmpty,"explicit missing component location ignored")
        try fm.moveItem(at:components,to:custom)
        let control=custom.appendingPathComponent("control/0.1.85")
        let before=try Data(contentsOf:relocated)
        app.apply(LocalModel(backend:.gguf,name:"trunk40",path:trunk.path))
        app.scan()
        try await wait{!app.scanning}
        try check(app.selected?.backend == .strata && app.selected?.name==name,"legacy trunk selection was not upgraded")
        app.context=8
        let mode=control.appendingPathComponent("test-mode")
        let closed=control.appendingPathComponent("closed")
        for scenario in ["cancel","unauthorized"] {
            try write(mode,scenario)
            app.start()
            if scenario=="cancel" {
                let loading=control.appendingPathComponent("loading")
                try await wait{regularSize(loading) != nil}
                app.stop()
                try await wait{app.phase == .off}
                try fm.removeItem(at:loading)
            }else{
                try await wait({app.phase == .off},allowError:true)
                try check(regularSize(control.appendingPathComponent("denied")) != nil && app.error.contains("身份验证失败"),"authentication failure did not terminate startup")
            }
            let started=control.appendingPathComponent("started")
            let path=try String(contentsOf:started,encoding:.utf8)
            try check(regularSize(closed) != nil && app.process==nil && !fm.fileExists(atPath:path),"leaked \(scenario) session")
            try fm.removeItem(at:closed)
            try fm.removeItem(at:started)
        }
        try fm.removeItem(at:mode)
        print("Strata optional MTP, cancellation during load and authentication cleanup OK")
        app.enableRouting()
        app.start()
        try await wait{app.phase == .ready}
        let session=try String(contentsOf:control.appendingPathComponent("started"),encoding:.utf8)
        try check(dict(URL(fileURLWithPath:session))?["qwen4_mtp"]==nil,"unavailable MTP passed to Control")
        try check(!app.borrowed && app.process?.isRunning==true && app.actualContext==8192 && app.usage.rows.isEmpty,"ownership, context or warmup accounting")
        try check(fm.fileExists(atPath:control.appendingPathComponent("loaded").path),"lazy load not warmed")
        try check(session != relocated.path && (try Data(contentsOf:relocated))==before,"original config modified")
        func local()->UsageCount {
            UsageReport(UsageBook(defaults).rows,period:2,selected:app.selected,models:app.models).local
        }
        let body:Object=["model":name,"messages":[["role":"user","content":"hello"]],"stream":false]
        let reply=try await app.json("/v1/chat/completions",body,at:app.endpoint)
        try check((reply["choices"] as? [Object])?.isEmpty==false,"client chat response")
        try await wait{local().calls==1}
        try check(local()==UsageCount(calls:1,reported:1,input:6,output:3,cache:2),"local API usage")
        app.draft="hello"
        app.send()
        try await wait{!app.generating}
        try check(app.turns.last?["content"]=="ok" && local()==UsageCount(calls:2,reported:2,input:12,output:6,cache:4,
                  timedTokens:3,seconds:0.125) && local().speed==24,"streaming chat usage and split timings")
        // This uses DEBUG's loopback host and in-memory key store, never the user's network or keychain.
        app.setSharing(true)
        try await wait{app.access != nil || !app.shareError.isEmpty}
        guard let access=app.access,access.url.hasPrefix("http://127.0.0.1:"),let token=await app.shareKeyForCopy()
            else{throw Issue("Strata loopback sharing failed")}
        var shared=try app.request("/chat/completions",body,at:access.url)
        try check(shared.value(forHTTPHeaderField:"Authorization")==nil,"private key sent to another port")
        shared.setValue("Bearer "+token,forHTTPHeaderField:"Authorization")
        let (_,response)=try await app.session.data(for:shared)
        try check((response as? HTTPURLResponse)?.statusCode==200,"shared Strata chat")
        try await wait{app.usage.rows.contains{$0.source=="lan"}}
        let report=UsageReport(app.usage.rows,period:2,selected:app.selected,models:app.models)
        try check(report.lan==UsageCount(calls:1,reported:1,input:6,output:3,cache:2) && report.total.calls==3,
                  "shared usage was lost or duplicated")
        func budget(_ caps:[String:Int],lan:Bool=false,stream:Bool=false,effort:String?=nil,flags:Object=[:],expect:String) async throws {
            var input:Object=caps
            input.merge(flags){v,_ in v}
            input["messages"]=[["role":"user","content":"budget"]]
            input["model"]=app.unifiedAccess ? LANAccess.alias:name
            input["reasoning_effort"]=effort
            input["stream"]=stream
            var req=try app.request("/chat/completions",input,at:app.localAPIURL)
            if lan {
                guard let url=app.currentShare.access?.url,url.hasPrefix("http://127.0.0.1:"),
                      let key=await app.shareKeyForCopy(one:app.unifiedAccess) else{throw Issue("Missing loopback share")}
                req=try app.request("/chat/completions",input,at:url)
                req.setValue("Bearer "+key,forHTTPHeaderField:"Authorization")
            }
            let (data,response)=try await app.session.data(for:req)
            let payload:Data
            if stream {
                try check(response.mimeType=="text/event-stream" && data.starts(with:"data: ".utf8) &&
                          data.range(of:Data("data: [DONE]".utf8)) != nil,"missing stream or terminal frame")
                payload=data.dropFirst(6).prefix(while:{$0 != 10})
            }else{payload=data}
            let result=try JSONSerialization.jsonObject(with:payload) as? Object
            let choice=(result?["choices"] as? [Object])?.first
            let message=choice?[stream ? "delta":"message"] as? Object
            try check((response as? HTTPURLResponse)?.statusCode==200 && message?["content"] as? String=="ok" &&
                      result?["caps"] as? [String:Int]==caps && result?["effort"] as? String==expect,
                      "short reply or changed client settings \(caps) LAN=\(lan) One=\(app.unifiedAccess)")
        }
        try await budget(["max_tokens":8],expect:"high")
        try await budget(["max_completion_tokens":64],lan:true,expect:"high")
        try await budget(["max_tokens":8],lan:true,flags:["think":false],expect:"high")
        try await budget(["max_tokens":129],expect:"high")
        app.setUnifiedAccess(true)
        try await wait{app.oneSharing.access != nil}
        try await budget(["max_completion_tokens":64],expect:"high")
        try await budget(["max_tokens":8],lan:true,stream:true,expect:"high")
        let source=URL(fileURLWithPath:#filePath).deletingLastPathComponent().appendingPathComponent("model-capabilities.json")
        let fixtures=try JSONSerialization.jsonObject(with:Data(contentsOf:source)) as! [String:[[Any]]]
        let shortReplies=fixtures["shortReplies"]!
        for row in shortReplies {
            try await budget(["max_tokens":8],lan:true,stream:true,flags:row[0] as! Object,expect:row[1] as! String)
        }
        try await budget(["max_tokens":64],lan:true,effort:"high",flags:["think":false],expect:"high")
        try await budget([:],expect:"high")
        try await wait{local().calls==6}
        let final=UsageReport(app.usage.rows,period:2,selected:app.selected,models:app.models)
        let expectedLAN=5+shortReplies.count
        try check(final.lan.calls==expectedLAN && final.total.calls==expectedLAN+6 && final.total.output==(expectedLAN+6)*3,
                  "duplicate or missing short reply usage")
        print("Strata Qwen4 short replies preserve caps and explicit effort for local, LAN and One OK")
        app.setSharing(false,one:true)
        app.setUnifiedAccess(false)
        app.setSharing(false)
        app.stop()
        try await wait{app.phase == .off}
        app.disableRouting()
        try check(app.process==nil && regularSize(control.appendingPathComponent("closed")) != nil,"owner pipe was not closed")
        try check(!fm.fileExists(atPath:session) && (try Data(contentsOf:relocated))==before,"private session cleanup")
        print("Strata relocated data and components, private launch, API, chat speed, LAN usage and owner cleanup OK")

        let other=Process(),port=try freePort(21701)
        other.currentDirectoryURL=control
        other.executableURL=control.appendingPathComponent("python/bin/python3")
        other.arguments=["-m","serve.server","--engine","strata","--config",relocated.path,"--host","127.0.0.1","--port",String(port)]
        other.environment=["PATH":"/usr/bin:/bin"]
        try other.run()
        defer {if other.isRunning {other.terminate();other.waitUntilExit()}}
        let address="http://127.0.0.1:\(port)"
        for _ in 0..<100 {
            if (try? await app.json("/v1/models",at:address,timeout:1)) != nil {break}
            try await Task.sleep(for:.milliseconds(50))
        }
        app.scan()
        try await wait{!app.scanning}
        let services=app.models.filter{$0.name==name}
        try check(services.count==1 && !app.models.contains{$0.name=="trunk40"},"duplicate service or alias")
        app.select(services[0])
        app.start()
        try await wait{app.phase == .ready}
        try check(app.borrowed && app.process==nil && app.port != port && app.actualContext==16384,"existing server was not borrowed")
        _=try await app.json("/v1/chat/completions",body,at:app.endpoint)
        try await wait{local().calls==7}
        let responseBody:Object=["model":name,"input":"budget","max_output_tokens":128]
        let short=try await app.json("/v1/responses",responseBody,at:app.endpoint)
        try check(short["output_text"] as? String=="ok","Responses API short answer on borrowed Strata")
        try await wait{local().calls==8}
        try check(local().output==23,"Responses API usage")
        app.stop()
        try await wait{app.phase == .off}
        _=try await app.json("/v1/models",at:address,timeout:1)
        try check(other.isRunning,"independent process was stopped")
        print("Strata standalone service reuse, alias filtering and disconnect OK")
        #if arch(arm64)
        // One real GGUF, two separate setup profiles. Their API IDs, saved
        // contexts and usage buckets must not be derived from the file name.
        let alt=home.appendingPathComponent("Models/shared")
        let altWeight=alt.appendingPathComponent("weights.gguf")
        let descriptor=field(1)+"a"+field(1,4)+field(1)+field(0,4)+field(0)
        let meta=header+field(1)+field(20)+"general.architecture"+field(8,4)+field(5)+"llama"+descriptor
        try write(altWeight,meta+String(repeating:"\0",count:128-meta.utf8.count+4))
        let sharedID="glimmer-\(UUID().uuidString.lowercased())-glm-5.3-flash"
        for kind in [Backend.polyStrata,.projectMaya] {
            let poly=kind == .polyStrata
            let install=home.appendingPathComponent(poly ? "PolyStrata":"project-maya")
            let dir=poly ? install.appendingPathComponent("terminal"):install
            let base=poly ? install.appendingPathComponent("engine"):install
            let exe=base.appendingPathComponent(poly ? "build-metal/strata-poly":"build-metal/maya-metal")
            let file=dir.appendingPathComponent(poly ? "strata-glm.json":"maya-glm.json")
            var opts=[poly ? "--model":"--gguf",altWeight.path,"--max-context","16384",
                      poly ? "--expert-profile":"--expert-profile-save",alt.appendingPathComponent("profile.bin").path]
            if poly {opts.insert(contentsOf:["--metal-optimize","--prefill-prefetch","--kv-sparse"],at:2)}
            let spec:Object=["model_name":sharedID,"exe":exe.path,"backend":"metal","args":opts,"tokenizer":tokenizer.path,
                             "cwd":base.path,"api_key":"external","host":"0.0.0.0","log":"unused"]
            try write(exe,"#!/bin/sh\nexit 1\n",executable:true)
            try write(dir.appendingPathComponent(".venv/bin/python"),"#!/bin/sh\nexec /usr/bin/python3 \"$@\"\n",executable:true)
            try write(dir.appendingPathComponent("serve/__init__.py"),"")
            try fm.copyItem(at:server,to:dir.appendingPathComponent("serve/server.py"))
            try save(file,spec)
            try check(files(alt).contains(where:{$0.backend==kind && $0.name==sharedID && $0.maxContext==16384}),"setup profile not found")
            let dflash=opts+["--dflash",shard.path]
            try save(file,spec.merging(["args":dflash]){_,v in v})
            try check(files(alt).first{$0.backend==kind}?.detectedTags==["dflash"],"explicit DFlash")
            try save(file,spec.merging(["args":dflash+["--no-draft"]]){_,v in v})
            try check(files(alt).first{$0.backend==kind}?.detectedTags==nil,"disabled drafter")
            try write(altWeight,quantized(17))
            for (recorded,expected) in [("unknown","Q5_K_M"),("ud-q4-k-xl","UD-Q4_K_XL")] {
                try save(file,spec.merging(["installer":["quant":recorded]]){_,v in v})
                try check(files(alt).first{$0.backend==kind && $0.name==sharedID}?.badges.contains(expected)==true,"fork precision")
            }
            try write(altWeight,meta+String(repeating:"\0",count:128-meta.utf8.count+4))
            try save(file,spec)
            try check(!files(prepared).contains(where:{$0.backend==kind}),"unrelated manual folder")
            for delta:Object in [["exe":altWeight.path],["args":opts+["--host","0.0.0.0"]],["args":opts+["--max-context","8"]]] {
                try save(file,spec.merging(delta){_,v in v})
                try check(!files(alt).contains(where:{$0.backend==kind}),"unsafe profile accepted")
            }
            try save(file,spec)
        }
        let plans=files(alt)
        try check(plans.count==2 && Set(plans.map(\.backend))==[.polyStrata,.projectMaya],"duplicate model or lost engine")
        app.models=plans
        for plan in plans {
            app.select(plan)
            app.context=8
            app.start()
            try await wait{app.phase == .ready}
            try check(app.actualContext==8192 && app.tag==sharedID && local().calls==0,"profile ID or usage leak")
            _=try await app.json("/v1/chat/completions",["model":sharedID,"messages":[["role":"user","content":"hello"]]],at:app.endpoint)
            try await wait{local().calls==1}
            try check(local().output==3 && local().cache==2,"profile usage")
            let dir=home.appendingPathComponent(plan.backend == .polyStrata ? "PolyStrata/terminal":"project-maya")
            let session=try String(contentsOf:dir.appendingPathComponent("started"),encoding:.utf8)
            app.stop()
            try await wait{app.phase == .off}
            try check(!fm.fileExists(atPath:session) && regularSize(dir.appendingPathComponent("closed")) != nil,"profile owner cleanup")
        }
        let cli=home.appendingPathComponent(".local/share/inferssd/current/bin/inferssd")
        try write(cli,"#!/bin/sh\nexec /usr/bin/python3 -B \"\(server.path)\" \"$@\"\n",executable:true)
        try fm.removeItem(at:home.appendingPathComponent("PolyStrata"))
        try fm.removeItem(at:home.appendingPathComponent("project-maya"))
        app.models=files(alt)
        guard let infer=app.models.first(where:{$0.backend == .inferSSD}) else{throw Issue("Missing InferSSD")}
        app.select(infer)
        app.context=8
        app.start()
        try await wait{app.phase == .ready}
        try check(app.chatName==altWeight.lastPathComponent && app.tag=="weights","InferSSD private name")
        _=try await app.json("/v1/chat/completions",["model":"weights","messages":[["role":"user","content":"hello"]]],at:app.endpoint)
        try await wait{local().calls==1}
        try check(local().input==6 && local().output==3 && local().cache==2,"InferSSD usage")
        app.stop()
        try await wait{app.phase == .off}
        print("PolyStrata, ProjectMaya and InferSSD discovery, isolation, private activation, usage and stop OK")
        #endif

    }
}
