import Foundation
import Combine
import SQLite3
@main struct Services {
    @MainActor static func checkUsageRefresh(_ path:String,defaults:UserDefaults) async throws {
        var db:OpaquePointer?
        precondition(sqlite3_open(path,&db)==SQLITE_OK)
        defer {sqlite3_close(db)}
        func sql(_ text:String) {precondition(sqlite3_exec(db,text,nil,nil,nil)==SQLITE_OK)}
        // Open the journal on the writer before Glimmer connects read-only.
        sql("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; SELECT count(*) FROM session_message")
        let visible=UsageSchedule(name:"local",visible:true)
        let hidden=UsageSchedule(name:"local",visible:false)
        precondition(visible.interval == .seconds(3) && hidden.interval == .seconds(60))
        let book=UsageBook(defaults,reader:OpenCodeUsage(path:path))
        @MainActor func wait(_ calls:Int,failed:Bool=false) async throws {
            for _ in 0..<120 {
                if !book.refreshing && book.external.unavailable==failed &&
                   book.external.rows.reduce(0,{$0+$1.values.calls})==calls {return}
                try await Task.sleep(for:.milliseconds(50))
            }
            let actual=book.external.rows.reduce(0){$0+$1.values.calls}
            throw Issue("Expected \(calls) calls (error \(failed)), got \(actual) (error \(book.external.unavailable))")
        }
        book.watch(visible)
        try await wait(2)
        let insert="INSERT INTO session_message SELECT * FROM session_message WHERE type='assistant' LIMIT 1"
        sql(insert)
        try await wait(3)
        book.watch(hidden)
        sql(insert)
        try await Task.sleep(for:.milliseconds(3200))
        precondition(book.external.rows.first?.values.calls==3)
        book.watch(visible)
        try await wait(4)
        sql("ALTER TABLE session_message RENAME TO paused")
        book.refresh()
        try await wait(4,failed:true)
        sql("ALTER TABLE paused RENAME TO session_message")
        book.refresh()
        try await wait(4)
        book.watch(UsageSchedule(name:"elsewhere",visible:true))
        try await wait(1)
        precondition(book.external.rows.first?.model=="elsewhere" && book.rows.isEmpty)
        book.watch(UsageSchedule(name:nil,visible:false))
        print("Usage refresh, idle, resume, WAL, read failure, retry and model switch OK")
    }

    static func checkCatalog(in root:URL)throws->LocalModel {
        let dir=root.appendingPathComponent("manifests/registry.ollama.ai/library/local")
        try fm.createDirectory(at:dir,withIntermediateDirectories:true)
        let digest=String(repeating:"a",count:64)
        let blobs=root.appendingPathComponent("blobs")
        try fm.createDirectory(at:blobs,withIntermediateDirectories:true)
        try Data(#"{"max_position_embeddings":4096,"text_config":{"max_position_embeddings":1048576}}"#.padding(toLength:990,withPad:" ",startingAt:0).utf8).write(to:blobs.appendingPathComponent("sha256-"+digest))
        func part(_ char:String,_ bytes:Int)throws->Object {
            let hash=String(repeating:char,count:64)
            try Data(repeating:32,count:bytes).write(to:blobs.appendingPathComponent("sha256-"+hash))
            return ["size":bytes,"digest":"sha256:"+hash]
        }
        let config=try part("b",401)
        var weight=try part("c",8),draft=try part("d",10)
        weight["mediaType"]="application/vnd.ollama.image.tensor"
        draft["name"]="draft/config.json"
        for tag in ["a","b"] {
            let manifest:Object=["config":config,"runner":"mlx","layers":[draft,weight,
                ["name":"config.json","digest":"sha256:"+digest,"size":990]]]
            try JSONSerialization.data(withJSONObject:manifest).write(to:dir.appendingPathComponent(tag))
        }
        let disk=Catalog.files([root.path],defaults:false)
        let api:Object=["models":[["name":"local:a","size":Int64(1409)],["name":"local:b","size":Int64(1500)],
                                   ["name":"local:a","size":Int64(1409)],["name":"hosted:latest","size":Int64(1000),"remote_model":"hosted"]]]
        let lm:Object=["key":"studio","type":"llm","quantization":["name":"q4_k_m"],
                       "capabilities":["vision":true,"trained_for_tool_use":true,"reasoning":["options":["on","off"]]]]
        precondition(Catalog.features(["capabilities":["tools","completion","thinking","vision","tools","audio"]]) == ["文本","视觉","工具","思考","音频"])
        precondition(Catalog.features(["capabilities":["vision":false,"trained_for_tool_use":false]])==nil)
        let blocked:Object=["vision_config":Object(),"input_modalities":["text","image"],"supported_parameters":["tools"],
                            "capabilities":["vision":false,"trained_for_tool_use":false,"reasoning":false],
                            "chat_template":"tools tool_calls enable_thinking"]
        precondition(Catalog.features(blocked)==["文本"])
        precondition(Catalog.features(["language_model_only":true,"capabilities":["text","vision"]])==["文本"])
        precondition(Catalog.features(["vision_config":Object(),"input_modalities":["text"]])==["文本"])
        var language=LocalModel(backend:.compatible,name:"language")
        language.readMetadata(["capabilities":["vision":false]])
        precondition(language.capabilities==["文本"])
        language.readMetadata(["language_model_only":true,"capabilities":["tools":true]])
        precondition(language.capabilities==["文本","工具"])
        let merged=Catalog.merge(disk,api,["models":[lm,lm]])
        precondition(merged.filter{$0.name=="local:a"}.map{$0.backend} == [.external])
        precondition(merged.first{$0.name=="local:a"}?.usageID==disk.first{$0.name=="local:a"}?.usageID)
        precondition(merged.first{$0.name=="local:a"}?.badges==["Ollama 服务","MLX"])
        precondition(merged.first{$0.name=="local:a"}?.contexts==[8,16,32,64,128,256,512,1024])
        precondition(Catalog.contextLimit(["max_position_embeddings":true])==nil)
        precondition(Catalog.contextLimit(["max_position_embeddings":Int.max])==nil)
        precondition(Catalog.contextLimit(["max_position_embeddings":123.5])==nil)
        precondition(merged.filter{$0.name=="local:b"}.map{$0.size}.sorted() == [1409,1500])
        precondition(merged.first{$0.backend == .studio}?.badges == ["LM Studio","Q4_K_M"])
        precondition(merged.first{$0.backend == .studio}?.capabilities == ["文本","视觉","工具","思考"])
        let variants:[Object]=[
            ["key":"gemma-4-26b-a4b","type":"embedding"],
            ["key":"gemma-4-26b-a4b","type":"llm","format":"gguf","quantization":["name":"unknown"],"selected_variant":"google/gemma-4-26b-a4b@q4_k_m"],
            ["key":"qwen3.5-9b","type":"llm","format":"mlx","quantization":["name":"4bit"]]]
        let studioModels=Catalog.serviceModels(.studio,["models":variants])
        precondition(studioModels.map(\.badges)==[["LM Studio","GGUF","Q4_K_M"],["LM Studio","MLX","4bit"]])
        let mixed:[Object]=[
            ["id":"mistral-small-awq","meta":["n_ctx_train":131072,"n_ctx":4096],"input_modalities":["text","image"]],
            ["id":"vec","task":"text-embedding"],["id":"rank","type":"reranking"],["id":"voice","type":"tts"],
            ["id":"audio","task":"automatic-speech-recognition"],["id":"embed","capabilities":["embedding"]],
            ["id":"BAAI/bge-m3"],["id":"Qwen/Qwen3-Embedding-8B"],["id":"nomic-embed-text-v1.5"],
            ["id":"bge-reranker-v2-m3"],["id":"text-embedding-3-small"],["id":"gemma","task":"text_to_speech"],
            ["id":"vision","output_modalities":["image"]],["id":"bad\nid"],["id":"broken","status":"FAILED"],
            ["id":"broken-nested","state":["value":" FAILED "]]]
        let filtered=Catalog.serviceModels(.compatible,["models":mixed.map{$0.merging(["servicePort":14211]){a,_ in a}}])
        precondition(filtered.count==1 && filtered[0].maxContext==131072 && filtered[0].serviceContext==4096)
        precondition(filtered[0].capabilities==["文本","视觉"] && filtered[0].badges.contains("AWQ"))
        let pathID="/home/user/hub/models--mlx-community--qwen3.5-9b-4bit/snapshots/123abc"
        let pathModels=Catalog.serviceModels(.compatible,["models":[
            ["id":pathID,"servicePort":14211],["id":"/tmp/Kimi-K2.5-00001-of-00002.gguf","servicePort":14212],
            ["id":"bge-m3","servicePort":14213,"task":"text-generation"]]],engines:[14211:.mlx,14212:.llamafile])
        precondition(pathModels.map(\.title)==["Qwen3.5 9B","Kimi-K2.5","BGE-M3"])
        precondition(pathModels[0].name==pathID && pathModels[0].badges.contains("4bit"))
        let apple:[Object]=[
            ["id":"claude-local/org--qwen4-35b-a3b-4bit","servicePort":14214,"owned_by":"basalt","is_loaded":true,
             "display_name":"org/qwen4-35b-a3b-4bit","context_window":32768,"capabilities":["completion","tools"]],
            ["id":"claude-local/org--other","servicePort":14214,"owned_by":"basalt","is_loaded":false],
            ["id":"vectors","servicePort":14214,"owned_by":"basalt","is_loaded":true,"task":"embedding"],
            ["id":"qwen4","servicePort":14215,"owned_by":"splash","input_modalities":["text","image"],"context_length":65536],
            ["id":"default","servicePort":14215,"owned_by":"splash","root":"qwen4"]]
        let macEngines=Catalog.serviceModels(.compatible,["models":apple],engines:[14214:.basalt,14215:.splash])
        precondition(macEngines.count==2 && macEngines[0].title=="org/Qwen4 35B-A3B" && macEngines[0].name.hasPrefix("claude-local/"))
        precondition(macEngines[0].serviceContext==32768 && macEngines[0].badges.contains("BASALT"))
        precondition(macEngines[1].name=="qwen4" && macEngines[1].serviceContext==65536 && macEngines[1].capabilities==["文本","视觉"])
        precondition(Catalog.serviceModels(.compatible,["models":apple]).count==2)
        precondition(merged.count==4 && Set(merged.map{$0.id}).count==4)
        let file=disk.first{$0.name=="local:a"}!
        let fingerprint=file.manifestDigest!
        func service(_ port:Int,_ hash:String)->Object {
            ["name":file.name,"size":file.size,"servicePort":port,"digest":hash]
        }
        let first=service(15101,"sha256:"+fingerprint.uppercased())
        let second=service(15102,String(repeating:"b",count:64))
        let conflict=Catalog.merge([file],["models":[second]],nil)
        precondition(conflict.count==2 && Set(conflict.map(\.usageID)).count==2)
        let scoped=Catalog.merge([file],["models":[first,second,first]],nil)
        let linked=scoped.first{$0.servicePort==15101}!
        let distinct=scoped.first{$0.servicePort==15102}!
        precondition(scoped.count==2 && linked.id != distinct.id && linked.usageID != distinct.usageID)
        precondition(scoped.allSatisfy{$0.separateService==true && !$0.readsOpenCode(in:scoped)})
        precondition(linked.usageID==file.usageID && linked.verifiedRepository()==file.path)
        precondition(linked.contextKey==file.contextKey && distinct.contextKey != file.contextKey)
        precondition(distinct.verifiedRepository()==nil)
        let manifests=root.appendingPathComponent("manifests").path
        precondition(Catalog.excluding(manifests,from:disk).isEmpty)
        precondition(Catalog.excluding(manifests,from:disk,keeping:[root.path])==disk)
        let detached=Catalog.excluding(manifests,from:[linked])[0]
        precondition(detached.repository==nil && detached.manifestPath==nil && detached.usageID==file.usageID)
        precondition(Catalog.merge([file,detached],nil,nil)==[linked])
        var cached=linked
        cached.capabilities=["文本","视觉"]
        cached.notes=["Q4"]
        func refresh(_ item:Object)->LocalModel {
            Catalog.merge([],["models":[item]],nil,previous:[cached])[0]
        }
        let unchanged=refresh(first)
        precondition(unchanged.capabilities==cached.capabilities && unchanged.maxContext==cached.maxContext)
        precondition(unchanged.notes==cached.notes && unchanged.repository==nil && unchanged.manifestPath==nil)
        var fresh=first
        fresh["max_context_length"]=4096
        fresh["capabilities"]=["completion"]
        precondition(refresh(fresh).maxContext==4096 && refresh(fresh).capabilities==["文本"])
        var resized=first
        resized["size"]=file.size+1
        for changed in [service(15102,fingerprint),service(15101,String(repeating:"c",count:64)),resized] {
            let next=refresh(changed)
            precondition(next.capabilities==nil && next.maxContext==nil && next.notes.isEmpty)
        }
        let copies=["/b","/a"].map{LocalModel(backend:.gguf,name:"copy",path:$0)}
        precondition(Catalog.merge(copies,nil,nil).map(\.path)==["/a","/b"])
        let remaining=Catalog.merge([],["models":[second]],nil,previous:scoped)
        precondition(remaining.count==1 && remaining.first?.id==distinct.id)
        let ambiguous=Catalog.merge([file],["models":[first,service(15102,fingerprint)]],nil)
        precondition(ambiguous.count==3 && Set(ambiguous.map(\.usageID)).count==3)
        let twoPorts:Object=["models":[15101,15102].map{["key":"same","type":"llm","servicePort":$0] as Object}]
        let studios=Catalog.merge([],nil,twoPorts)
        precondition(studios.count==2 && Set(studios.map(\.id)).count==2)
        let original=LocalModel(backend:.studio,name:"same",servicePort:15102)
        var split=[original]
        for _ in 0..<2 {
            split=Catalog.merge([],nil,twoPorts,previous:split)
            split=try JSONDecoder().decode([LocalModel].self,from:JSONEncoder().encode(split))
            precondition(split.count==2 && Set(split.map(\.usageID)).count==2)
            precondition(split.first(where:{$0.servicePort==15102})?.usageID==original.usageID)
        }
        let cloud:Object=["name":"cloud:cloud","servicePort":13000]
        let byModel:Object=["model":file.name,"servicePort":15101,"size":file.size,"digest":fingerprint,
                            "remote_host":NSNull(),"capabilities":["COMPLETION"]]
        let mixedTags=Catalog.merge([file],["models":[byModel,["model":"remote","remote_model":"x","size":file.size],
                              ["model":"embed","size":file.size,"capabilities":["embedding"]]] as [Object]],nil)
        precondition(mixedTags.count==1 && mixedTags.first?.usageID==file.usageID && mixedTags.first?.name==file.name)
        let otherAPI:Object=["models":[["id":"cloud","servicePort":13000],["id":"embed","type":"embedding","servicePort":13001]]]
        precondition(Catalog.merge([],["models":[cloud]],nil,otherAPI).isEmpty)
        let apiModels:[Object]=[15101,15102].map{["id":"local","servicePort":$0,"owned_by":"engine"]}
        let apiEngines:[Int:APIEngine]=[15101:.mlx,15102:.mlx]
        func endpoints(_ rows:[Object],previous:[LocalModel]=[])->[LocalModel] {
            Catalog.merge([],nil,nil,["models":rows],previous:previous,engines:apiEngines)
        }
        let moved=endpoints([apiModels[1]])[0]
        precondition(moved.usageID==endpoints([apiModels[0]])[0].usageID)
        let legacy=LocalModel(backend:.compatible,name:"local",servicePort:15101)
        do {
            let suite="glimmer.legacy-catalog."+UUID().uuidString
            let prefs=UserDefaults(suiteName:suite)!
            defer {prefs.removePersistentDomain(forName:suite)}
            let bad=LocalModel(backend:.compatible,name:"mmprojF16.gguf",capabilities:["文本"],servicePort:15102)
            let hybrid=LocalModel(backend:.compatible,name:"Qwen3-TTS-Chat",capabilities:["文本","音频"],servicePort:15101)
            let tagged=LocalModel(backend:.external,name:"mmproj-F16.gguf:latest",capabilities:["文本"])
            let disk=LocalModel(backend:.ollama,name:"Qwen4-DFlash2-draft-Q8_0.gguf:Q8_0")
            let custom=LocalModel(backend:.compatible,name:"mmproj-F16.gguf@my-chat",servicePort:15101)
            prefs.set(try JSONEncoder().encode([bad,tagged,disk,legacy,hybrid,custom]),forKey:"modelCatalog")
            prefs.set(ModelLibrary.version-1,forKey:"modelCatalogVersion")
            prefs.set(bad.id,forKey:"lastModel")
            let library=ModelLibrary(prefs)
            let restored=library.restore()
            precondition(!library.hasCatalog && restored?.models==[legacy,hybrid,custom] && restored?.selected==legacy)
            precondition(prefs.array(forKey:"apiPorts") as? [Int]==[15101,15102])
            prefs.removeObject(forKey:"modelCatalog")
            prefs.set(try JSONEncoder().encode(tagged),forKey:"lastSelection")
            precondition(library.restore()==nil)
        }
        let upgraded=endpoints([apiModels[0]],previous:[legacy])
        precondition(endpoints([apiModels[1]],previous:upgraded)[0].usageID==legacy.usageID)
        precondition(moved.usageID != endpoints([["id":"local","servicePort":15102,"owned_by":"other"]])[0].usageID)
        let duplicates=endpoints(apiModels)
        precondition(duplicates.allSatisfy{$0.separateService==true} && Set(duplicates.map(\.usageID)).count==2)
        precondition(endpoints([apiModels[0]],previous:duplicates)[0].id==duplicates.first{$0.servicePort==15101}?.id)
        let pinned=endpoints(apiModels,previous:[moved])
        precondition(pinned.first(where:{$0.servicePort==15102})?.usageID==moved.usageID)
        precondition(Set(pinned.map(\.usageID)).count==2 && endpoints(apiModels,previous:pinned)==pinned)
        let manual=Catalog.merge([],nil,nil,["models":apiModels])
        precondition(manual[0].id != manual[1].id && manual.allSatisfy{$0.apiEngine==nil})
        let slug="qwen4-35b-a3b-ud-q4_k_xl"
        let activeRow:Object=["id":slug,"servicePort":15101,"status":"loaded"]
        func adopted(_ overrides:Object)->Bool {
            let item=activeRow.merging(overrides){_,new in new}
            return !ServiceCatalog.runningAPIs([],listing:["models":[item]],engines:[15101:.projectMaya],matches:[:]).isEmpty
        }
        let invalid:[Object]=[["is_ready":"false"],["is_loaded":1],["status":""],["is_ready":false],["state":["value":"unloaded"]]]
        precondition(!invalid.contains(where:adopted))
        for flags in invalid+[["state":"reloading"]] {
            let item=activeRow.merging(flags){_,new in new}
            precondition((try? ServiceCatalog.requiresUnload(item))==nil)
        }
        precondition((try? ServiceCatalog.requiresUnload(activeRow))==true)
        precondition((try? ServiceCatalog.requiresUnload(["status":"unloaded"]))==false)
        precondition(adopted(["state":["value":"active"],"is_ready":true,"is_loaded":true]))
        precondition(ServiceCatalog.activity(["is_ready":true]) == .active)
        precondition(ServiceCatalog.activity(["is_ready":false]) == .pending)
        precondition(ServiceCatalog.activity(["is_ready":false,"is_loaded":false]) == .unloaded)
        precondition(ServiceCatalog.activity(["state":["value":"reloading"],"is_ready":true]) == .pending)
        let strata:[Object]=[
            ["id":slug,"servicePort":15101,"architecture":["input_modalities":["text","image"],"output_modalities":["text"]]],
            ["id":"trunk40","servicePort":15101,"alias_of":slug],
            ["id":"broken","servicePort":15101,"status":["value":"failed"]],
            ["id":"broken2","servicePort":15101,"status":"error"],
            ["id":"not-chat","servicePort":15101,"architecture":["output_modalities":["image"]]]
        ]
        let chat=Catalog.serviceModels(.compatible,["models":strata],engines:[15101:.strata])
        precondition(chat.count==1 && chat[0].name==slug && chat[0].title=="Qwen4 35B-A3B")
        precondition(chat[0].capabilityLabels==["文本","视觉"] && chat[0].badges.contains("STRATA"))
        let installed=LocalModel(backend:.strata,name:slug,path:"/model-a/trunk40.gguf")
        let paired=Catalog.merge([installed],nil,nil,["models":strata],previous:chat,engines:[15101:.strata])
        precondition(paired.count==1 && paired[0].id==installed.id && paired[0].usageID==chat[0].usageID)
        precondition(Catalog.merge([installed],nil,nil,previous:paired)==paired)
        let copy=LocalModel(backend:.strata,name:slug,path:"/model-b/trunk40.gguf")
        let several=Catalog.merge([installed,copy],nil,nil,["models":strata],previous:paired,engines:[15101:.strata])
        precondition(several.count==3 && Set(several.map(\.usageID)).count==3)
        let live=Catalog.merge([installed],nil,nil,["models":strata+[["id":slug,"servicePort":15102]]],
                               engines:[15101:.strata,15102:.strata])
        precondition(live.count==3 && live.filter{$0.showsPort}.count==2)
        precondition(Catalog.merge([installed],nil,nil,["models":strata]).count==2)
        let absolute="/models/team/Qwen4-35B-A3B-Q4_K_M-00001-of-00002.gguf"
        let served=Catalog.serviceModels(.compatible,["models":[["id":absolute,"servicePort":15102]]],engines:[15102:.llama])
        precondition(served.first?.name==absolute && served.first?.title=="Qwen4 35B-A3B")
        print("Ollama digest matching, ambiguous copies and same-name service isolation OK")
        return file
    }
    static func checkPorts(_ root:URL)throws {
        let ports=LocalPorts.parseListeners("p1\ncollama\nn127.0.0.1:15101\np2\ncLM Studio\nn*:15102\np3\ncother\nn127.0.0.1:15103\n")
        precondition(ports.byKind == [.external:[15101],.studio:[15102]])
        let collision=LocalPorts.parseListeners("p7\ncollama\nn*:12001\np8\ncinferssd-server\nn127.0.0.1:12001\np9\ncvllm\nn*:12002\np10\ncsglang\nn*:12002\np11\ncvllm\nn*:12003\n")
        precondition(collision.engines==[12003:.vllm])
        let owners=LocalPorts.parseListeners("p4\ncinferssd-server\nn*:12101\np5\ncinferssd-server\nn127.0.0.1:12101\np6\ncinferssd-server\nn*:12102\np7\ncOther\nn127.0.0.1:12102\np8\ncinferssd-server\nn*:12103\nn127.0.0.1:12103\n")
        precondition(owners.engines==[12103:.inferSSD] && owners.byKind[.compatible]==[12103])
        let pinned=Array(12100...12111)
        precondition(LocalPorts.candidates(.compatible,env:[:],entries:[],found:[.compatible:[12003]],cached:pinned)==pinned)
        let saturated=LocalPorts.candidates(.external,env:[:],entries:[],found:[.external:[12003]],cached:pinned)
        precondition(saturated.count==12 && saturated.contains(12003))
        let active=[12003,12004,12005]
        let crowded=LocalPorts.candidates(.external,env:["OLLAMA_HOST":"127.0.0.1:13001"],entries:[],
                                          found:[.external:active],cached:pinned)
        precondition(crowded.count==12 && crowded.first==13001 && crowded.contains(11434) &&
                     active.allSatisfy(crowded.contains))
        let detected=LocalPorts.parseListeners("p4\ncPython\nn127.0.0.1:15104\np5\ncPython3.12\nn*:15105\np6\ncllama-server\nn*:15106\np7\ncPython\nn192.168.0.2:15107\n") {pid in
            precondition(pid==4 || pid==5)
            return LocalPorts.pythonEngine(pid==4 ? "/opt/bin/python3 -u -m mlx_lm.server --model x":"python -m http.server")
        }
        precondition(detected.engines==[15104:.mlx,15106:.llama])
        let exact=LocalPorts.parseListeners("p8\ncmlx_lm.server_v2\nn127.0.0.1:15108\nn127.0.0.1:15108->127.0.0.1:15109\n")
        precondition(exact.engines==[15108:.mlx])
        let native=LocalPorts.parseListeners("p9\ncllamafile\nn*:15109\np10\ncmistralrs-server\nn127.0.0.1:15110\np11\ncmistralrs-other\nn*:15111\n")
        precondition(native.engines==[15109:.llamafile,15110:.mistralrs])
        let apple=LocalPorts.parseListeners("p20\ncbasalt\nn*:15112\np21\ncBasalt\nn127.0.0.1:15113\np22\ncBasalt-other\nn*:15114\n")
        precondition(apple.engines==[15112:.basalt,15113:.basalt])
        let infer=LocalPorts.parseListeners("p23\ncinferssd-server\nn*:15115\np24\ncinferssd\nn*:15116\np25\ncinferssd-server-alt\nn*:15117\n")
        precondition(infer.engines==[15115:.inferSSD])
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine maya --config maya.json")==APIEngine.projectMaya)
        precondition(LocalPorts.pythonEngine(#"python "/AI Lab/project-maya/serve/server.py" "--engine=strata""#)==APIEngine.projectMaya)
        precondition(LocalPorts.pythonEngine("python /opt/PolyStrata/terminal/serve/server.py --engine strata")==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine("/opt/PolyStrata/terminal/.venv/bin/python -m serve.server --engine=strata")==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --config /opt/PolyStrata/terminal/strata-demo.json")==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --prompt /opt/PolyStrata/terminal/strata-demo.json")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python /opt/NotPolyStrata/terminal/serve/server.py --engine strata")==APIEngine.strata)
        let renamed=root.appendingPathComponent("Renamed AI")
        let control=renamed.appendingPathComponent("terminal")
        try fm.createDirectory(at:control.appendingPathComponent("serve"),withIntermediateDirectories:true)
        try Data().write(to:control.appendingPathComponent("serve/server.py"))
        let serving="python \(control.path)/serve/server.py --engine strata"
        precondition(LocalPorts.pythonEngine(serving)==APIEngine.strata)
        precondition(LocalPorts.pythonEngine(serving,polyHome:renamed.path)==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine(serving,polyHome:control.path+"/")==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine(serving,polyHome:renamed.path+"2")==APIEngine.strata)
        try Data().write(to:renamed.appendingPathComponent("polystrata.py"))
        precondition(LocalPorts.pythonEngine(serving)==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine("\(control.path)/.venv/bin/python3.12 -m serve.server --engine=strata")==APIEngine.polyStrata)
        let configPath="\(control.path)/strata-qwen.json"
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --config \(configPath)")==APIEngine.polyStrata)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --prompt \(configPath)")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --config /tmp/other.json --config \(configPath)")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --config /tmp/a.json --prompt /opt/PolyStrata/terminal/strata-demo.json")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine-bin /opt/Basalt-Ada/bin/basalt")==APIEngine.basaltAda)
        precondition(LocalPorts.pythonEngine("/Applications/Splash.app/python/bin/python3 -u -P -m server.server /My Models/Qwen --model qwen4 --binary /My Apps/Splash/engine/splash --port 8000 --serve-record /tmp/record")==APIEngine.splash)
        precondition(LocalPorts.pythonEngine("python -m server.server /data --model q --binary /src/build/splash --port 8877")==APIEngine.splash)
        precondition(LocalPorts.pythonEngine("python -m server.server /data --model q --binary /src/build/other --port 8877")==nil)
        precondition(LocalPorts.pythonEngine("python /opt/bin/vllm serve model")==APIEngine.vllm)
        precondition(LocalPorts.pythonEngine("python -m vllm.entrypoints.cli.main serve model")==APIEngine.vllm)
        precondition(LocalPorts.pythonEngine("python /opt/bin/sglang serve --model-path model")==APIEngine.sglang)
        precondition(LocalPorts.pythonEngine(#"python -m "sglang.cli.main" "serve" --model-path tiny"#)==APIEngine.sglang)
        precondition(LocalPorts.pythonEngine("python -m mlx_lm server --model tiny")==APIEngine.mlx)
        precondition(LocalPorts.pythonEngine(#""/AI Lab/bin/python3" "/AI Lab/bin/mlx_lm" server_v2"#)==APIEngine.mlx)
        precondition(LocalPorts.pythonEngine("python -m mlx_lm.server_v2 --model tiny")==APIEngine.mlx)
        precondition(LocalPorts.pythonEngine("python -m mlx_vlm server --model tiny")==APIEngine.vlm)
        precondition(LocalPorts.pythonEngine("python -I -X utf8 -m llama_cpp.server")==APIEngine.llama)
        precondition(LocalPorts.pythonEngine(#"python "-m" "serve.server" "--engine=strata""#)==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python -m llama_cpp.server")==APIEngine.llama)
        precondition(LocalPorts.pythonEngine("python -m mlx_vlm.server")==APIEngine.vlm)
        precondition(LocalPorts.pythonEngine("python -m serve.server --engine strata --config model.json")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine(#""/AI Lab/python3" "/AI Lab/serve/server.py" "--engine" "strata""#)==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python ./serve/server.py --engine=strata")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("python /opt/strata.py serve")==APIEngine.strata)
        precondition(LocalPorts.pythonEngine("~/My Projects/mlx/.venv/bin/python3.12 -u -m mlx_lm.server")==APIEngine.mlx)
        precondition(LocalPorts.pythonEngine("/Users/demo/Python Projects/.venv/bin/python3.12 -m mlx_lm.server")==APIEngine.mlx)
        precondition(LocalPorts.pythonEngine("/Users/demo/AI - Lab/bin/python3 -m mlx_lm.server")==APIEngine.mlx)
        precondition(LocalPorts.pythonEngine("python /opt/bin/llama_cpp.server models/vllm serve")==APIEngine.llama)
        for folder in ["Python Lab","My AI Projects","AI - Lab","模型  -  测试"] {
            let bin=root.appendingPathComponent(folder+"/bin")
            try fm.createDirectory(at:bin,withIntermediateDirectories:true)
            try Data().write(to:bin.appendingPathComponent("python"))
            try Data().write(to:bin.appendingPathComponent("vllm"))
            precondition(LocalPorts.pythonEngine("\(bin.path)/python \(bin.path)/vllm serve model")==APIEngine.vllm)
            precondition(LocalPorts.pythonEngine("\(folder)/bin/python -m mlx_lm.server",workingDirectory:{root})==APIEngine.mlx)
            precondition(LocalPorts.pythonEngine("python \(folder)/bin/vllm serve model",workingDirectory:{root})==APIEngine.vllm)
        }
        for name in ["other","ordinary script"] {
            let script=root.appendingPathComponent(name)
            try Data().write(to:script)
            precondition(LocalPorts.pythonEngine("python \(script.path) x/mlx_lm.server")==nil)
            precondition(LocalPorts.pythonEngine("python \(script.path) models/vllm serve")==nil)
            precondition(LocalPorts.pythonEngine("python ./\(name) x/mlx_lm.server",workingDirectory:{root})==nil)
        }
        precondition(LocalPorts.pythonEngine(#""/AI Lab/bin/Python" '/AI Lab/bin/mlx_vlm.server' --port 8123"#)==APIEngine.vlm)
        precondition(LocalPorts.pythonEngine(#"'/AI Lab/python3' -m "sglang.launch_server""#)==APIEngine.sglang)
        for invalid in ["python -c test -m mlx_lm.server","python unrelated.py vllm serve","python -m llama_cpp.server.unknown",
                        "python -m mlx_lm generate --prompt server","python /bin/mlx_lm server_v22",
                        "python -m mlx_vlm generate server","python -m mlx_lm.server_v2.inspect",
                        "python /bin/sglang generate serve","python unrelated.py sglang serve",
                        "python -m sglang.cli.main version","python -m vllm.entrypoints.cli.main bench serve",
                        "python -X utf8 -c print(1) -m mlx_lm server",
                        "python /opt/server.py --engine strata","python -m serve.server --engine strata-other",
                        "python -m serve.server --prompt --engine strata","python arbitrary.py /opt/serve/server.py --engine strata",
                        "python -m serve.server --engine mock","python strata.py inspect",
                        "python -m serve.server --engine maya-test","python -m serve.server --prompt --engine maya",
                        "python -m serve.server --engine-bin /opt/OtherBasalt-Ada/bin/basalt",
                        "python -m serve.server --engine-bin /opt/other --prompt /opt/Basalt-Ada/bin/basalt",
                        "python -m serve.server --prompt --engine-bin /opt/Basalt-Ada/bin/basalt",
                        "python -c 'python /opt/PolyStrata/terminal/serve/server.py --engine strata'",
                        "/AI Lab/bin/python -c test /AI Lab/bin/mlx_lm.server","python -m http.server /bin/mlx_lm.server",
                        "python /My Scripts/other.py bin/vllm serve","python /bin/other /bin/mlx_lm.server",
                        "other -m mlx_lm.server","python /bin/vllm --help","python -m '/bin/mlx_lm.server'",
                        "python - x/mlx_lm.server","/AI - Lab/bin/python -c test -m mlx_lm.server",
                        "python '/bin/other mlx_lm.server'","python '/bin/mlx_lm.server"] {
            precondition(LocalPorts.pythonEngine(invalid)==nil)
        }
        let start=DispatchTime.now()
        let partial=LocalPorts.output("/bin/sh",["-c","printf partial; exec /bin/sleep 3"],deadline:start+0.2)
        precondition(partial.isEmpty && DispatchTime.now()<start+2)
        precondition(LocalPorts.output("/bin/echo",["ok"],deadline:.now()+2)=="ok\n")
        precondition(OpenCodeEndpoint.localPort("https://elsewhere:15000")==nil)
        precondition(OpenCodeEndpoint.localPort("127.0.0.1:99999")==nil)
        precondition(OpenCodeEndpoint.localPort("http://localhost:15100/v1/")==15100)
        let config=root.appendingPathComponent("client-test.jsonc")
        let env=["OPENCODE_CONFIG":config.path]
        let local=LocalModel(backend:.ollama,name:"qwen:4b")
        func read()->OpenCodeEndpoint? {
            OpenCodeEndpoint.match(OpenCodeEndpoint.read(home:root,env:env),local)
        }
        let implicit=#"{"providers":{"ollama":{"models":{"qwen:4b":{}}}}}"#
        try Data(implicit.utf8).write(to:config)
        let original=read()!
        precondition(original.port==11434 && original.sync(to:11435))
        precondition(read()?.port==11435 && !original.sync(to:11436))
        let escaped=#"{"providers":{"a":{"settings":{"baseURL":"http:\/\/localhost:08123\/v1"},"models":{"a":{}}},"b":{"settings":{"baseURL":"http:\/\/localhost:08123\/v1"},"models":{"qwen:4b":{}}}}}"#
        try Data(escaped.utf8).write(to:config)
        precondition(read()?.port==8123 && read()?.sync(to:12009)==true)
        let revised=try String(contentsOf:config,encoding:.utf8)
        precondition(revised==escaped.replacingOccurrences(of:":08123",with:":12009",options:.backwards,range:escaped.range(of:":08123",options:.backwards)))
        let shared=#"{"provider":{"x":{"options":{"baseURL":"http://localhost:12000/v1"},"models":{"qwen:4b":{},"other":{}}}}}"#
        try Data(shared.utf8).write(to:config)
        let compatible=LocalPorts.candidates(.compatible,env:env,entries:OpenCodeEndpoint.read(home:root,env:env),
                                             found:[.compatible:[12001]],cached:[12000,12002])
        precondition(compatible==[12000,12002,12001])
        precondition(read()?.sync(to:11435)==false)
        let unmodified=try String(contentsOf:config,encoding:.utf8)
        precondition(unmodified==shared)
        try Data(shared.replacingOccurrences(of:"localhost",with:"example.com").utf8).write(to:config)
        precondition(read()==nil)
        let override=#"{"providers":{"local":{"settings":{"baseURL":"http://localhost:11434/v1","apiKey":"provider"},"models":{"short":{"modelID":"qwen","settings":{"baseURL":"http://127.0.0.1:12002/v1","apiKey":"local"}}}}}}"#
        try Data(override.utf8).write(to:config)
        let latest=LocalModel(backend:.ollama,name:"qwen:latest")
        let entries=OpenCodeEndpoint.read(home:root,env:env)
        precondition(entries.map(\.port)==[12002])
        precondition(OpenCodeEndpoint.localAPIKey(entries,port:12002,routes:[],engine:.inferSSD)=="local")
        precondition(OpenCodeEndpoint.localAPIKey(entries,port:11434,routes:[],engine:.inferSSD)==nil)
        // A scan shares its initial snapshot. Activation must recheck the file and the listener.
        func credential(_ snapshot:[OpenCodeEndpoint]?,_ owners:[Int:APIEngine]=[12002:.inferSSD])->String? {
            LocalPorts.serviceKey(12002,engines:owners,entries:snapshot,home:root,env:env,routes:[])
        }
        let updated=override.replacingOccurrences(of:#""apiKey":"local""#,with:#""apiKey":"changed""#)
        try Data(updated.utf8).write(to:config)
        precondition(credential(entries)=="local" && credential(nil)=="changed")
        precondition(credential(entries,[:])==nil && credential([], [12002:.inferSSD])==nil)
        precondition(credential(entries,[12002:.llama])==nil)
        precondition(OpenCodeEndpoint.match(entries,latest)?.sync(to:12003)==false)
        try Data(override.utf8).write(to:config)
        let other=LocalModel(backend:.gguf,name:"qwen")
        precondition(OpenCodeEndpoint.match(entries,latest,catalog:[latest,other])==nil)
        precondition(OpenCodeEndpoint.match(entries,LocalModel(backend:.gguf,name:latest.name))==nil && read()==nil)
        precondition(OpenCodeEndpoint.match(entries,latest)?.sync(to:12003)==true)
        let changed=try String(contentsOf:config,encoding:.utf8)
        precondition(changed==override.replacingOccurrences(of:"12002",with:"12003"))
        let mixed=changed.replacingOccurrences(of:#""short":"#,with:#""chat":{},"short":"#)
            .replacingOccurrences(of:#","apiKey":"local""#,with:"")
        try Data(mixed.utf8).write(to:config)
        let providers=OpenCodeEndpoint.read(home:root,env:env)
        precondition(OpenCodeEndpoint.localAPIKey(providers,port:12003,routes:[],engine:.inferSSD)==nil)
        precondition(OpenCodeEndpoint.match(providers,latest)?.sync(to:12004)==false)
        try Data(mixed.replacingOccurrences(of:"127.0.0.1",with:"example.com").utf8).write(to:config)
        precondition(OpenCodeEndpoint.match(OpenCodeEndpoint.read(home:root,env:env),latest)==nil)
        let legacy=#"{"provider":{"local":{"models":{"short":{"id":"qwen:latest","options":{"baseURL":"http://localhost:12005/v1"}}}}}}"#
        try Data(legacy.utf8).write(to:config)
        let nested=OpenCodeEndpoint.match(OpenCodeEndpoint.read(home:root,env:env),LocalModel(backend:.external,name:"qwen"))
        precondition(nested?.port==12005 && nested?.sync(to:12006)==true)
        precondition(OpenCodeEndpoint.read(home:root,env:env).first?.port==12006)
        let source=root.appendingPathComponent("opencode.json"),extra=root.appendingPathComponent("opencode.jsonc")
        let first=#"{"providers":{"shared":{"settings":{"baseURL":"http://localhost:12001/v1","apiKey":"old"},"models":{"a":{}}},"independent":{"settings":{"baseURL":"http://localhost:12002/v1","apiKey":"keep"},"models":{"b":{}}}}}"#
        let second=#"{"provider":{"shared":{"options":{"baseURL":"https://remote.invalid/v1"}}}}"#
        func verifySources() {
            let items=OpenCodeEndpoint.read(home:root,env:["OPENCODE_CONFIG_DIR":root.path])
            precondition(items.map(\.key)==["independent"])
            precondition(OpenCodeEndpoint.localAPIKey(items,port:12001,routes:[],engine:.inferSSD)==nil)
            precondition(OpenCodeEndpoint.localAPIKey(items,port:12002,routes:[],engine:.inferSSD)=="keep")
        }
        try Data(first.utf8).write(to:source)
        try Data(second.utf8).write(to:extra)
        verifySources()
        try fm.removeItem(at:extra)
        let both=String(first.dropLast())+","+String(second.dropFirst())
        try Data(both.utf8).write(to:source)
        verifySources()
        print("OpenCode default, conflict, edit protection, shared/remote exclusions and listener filters OK")
    }
    @MainActor static func checkAPIRoutes(_ root:URL,ports:[Int])async throws {
        let home=root.appendingPathComponent("api-home")
        let config=home.appendingPathComponent(".config/opencode/opencode.json")
        try fm.createDirectory(at:config.deletingLastPathComponent(),withIntermediateDirectories:true)
        let initial=#"{"provider":{"example":{"options":{"baseURL":"http://127.0.0.1:\#(ports[0])/v1"},"models":{"other-model":{}}}}}"#
        try Data(initial.utf8).write(to:config)
        let m=Model()
        m.portHome=home
        let (_,_,listing)=await m.probes.scan([],[],[ports[0]])
        m.models=Catalog.serviceModels(.compatible,listing)
        precondition(m.models.count==1)
        let selected=m.models[0]
        m.apply(selected)
        m.start()
        for _ in 0..<100 where m.phase != .ready {try await Task.sleep(for:.milliseconds(50))}
        precondition(m.phase == .ready && m.port != ports[0])
        precondition(OpenCodeEndpoint.read(home:home,env:[:]).first?.port==m.port)
        m.stop()
        for _ in 0..<100 where m.phase != .off {try await Task.sleep(for:.milliseconds(50))}
        precondition(m.phase == .off && m.preferences.array(forKey:"apiPorts")==nil)
        let restored=Model(preferences:m.preferences)
        restored.portHome=home
        restored.scan()
        for _ in 0..<240 where restored.scanning {try await Task.sleep(for:.milliseconds(50))}
        precondition(!restored.scanning && restored.models.contains{$0.id==selected.id})
        try Data("{}".utf8).write(to:config)
        restored.scan()
        for _ in 0..<240 where restored.scanning {try await Task.sleep(for:.milliseconds(50))}
        precondition(!restored.scanning && !restored.models.contains{$0.id==selected.id})

        let manual=Model()
        var scanning=[Bool]()
        let observingScan=manual.scanProgress.$active.sink {scanning.append($0)}
        for port in [ports[3],ports[4],ports[5],ports.last!,ports[0]] {
            let stale=LocalModel(backend:.studio,name:"previous",servicePort:port)
            manual.models=[stale]
            manual.apply(stale)
            var refreshes=0
            let observer=manual.objectWillChange.sink {refreshes+=1}
            let accepted=await manual.addService(port)
            observer.cancel()
            precondition(accepted || refreshes==0,"列表未变化时不应刷新整个窗口")
            precondition(accepted==(port==ports[0]) && !manual.scanning)
            precondition(scanning.suffix(3)==[false,true,false],"接入完成或失败后应重新启用目录和接入操作")
        }
        observingScan.cancel()
        precondition(manual.models.count==1 && manual.selected?.id==selected.id)
        precondition(manual.preferences.array(forKey:"apiPorts") as? [Int]==[ports[0]])
        print("OpenCode upstream restoration and stale native API port replacement OK")
    }
    @MainActor static func checkServiceChats() {
        let m=Model()
        func studio(_ size:Int,_ port:Int=18511,_ digest:String?=nil)->LocalModel {
            var row:Object=["key":"Orbit-7B","type":"llm","servicePort":port,"size_bytes":size,
                            "quantization":["name":size==1500 ? "Q4_K_M":"Q8_0"]]
            if let digest {row["digest"]=digest}
            return Catalog.serviceModels(.studio,["models":[row]])[0]
        }
        let q4=studio(1500),q8=studio(2700)
        precondition(q4.id==q8.id && q4.conversationID != q8.conversationID)
        m.apply(q4)
        m.draft="private"
        m.turns=[["role":"user","content":"first"]]
        m.apply(q8)
        precondition(m.turns.isEmpty && m.draft.isEmpty)
        m.draft="new"
        m.apply(studio(1500,18512))
        precondition(m.turns.isEmpty && m.draft.isEmpty)
        m.apply(q4)
        precondition(m.draft=="private" && m.turns.first?["content"]=="first")
        let a=studio(1500,18511,String(repeating:"a",count:64))
        m.apply(a)
        precondition(m.draft=="private" && m.turns.first?["content"]=="first")
        m.apply(studio(1500,18511,String(repeating:"b",count:64)))
        precondition(m.turns.isEmpty && m.draft.isEmpty)
        m.apply(q8)
        precondition(m.draft=="new")
        m.apply(a)
        precondition(m.draft=="private")
        print("LM Studio replacement, independent ports, verified digest and drafts OK")
    }
    @MainActor static func main()async throws {
        checkServiceChats()
        let retry=Model()
        retry.showNotice("未找到 llama.cpp， 请检查 MLX-LM 环境。")
        precondition(retry.notice?.text=="未找到 llama.cpp 请检查 MLX-LM 环境")
        retry.apply(LocalModel(backend:.mlx,name:"missing",path:retry.portHome.path))
        var labels=[Phase]()
        let observed=retry.$displayPhase.sink{labels.append($0)}
        for _ in 0..<3 {
            let last=retry.notice?.id
            retry.start()
            precondition(retry.notice?.id==last)
            for _ in 0..<100 where retry.phase != .off {try await Task.sleep(for:.milliseconds(10))}
            precondition(retry.phase == .off && retry.notice?.text.contains("配置")==true && retry.notice?.id != last && retry.process==nil)
        }
        try await Task.sleep(for:.milliseconds(350))
        observed.cancel()
        precondition(labels == [.off])
        print("Fast MLX retries preserve the failure message and never paint a transient phase")
        let m=Model()
        let engine=try fixtureEngine()
        defer {try? fm.removeItem(at:engine)}
        m.base=engine
        m.folders=[CommandLine.arguments[1]]
        let signals=URL(fileURLWithPath:CommandLine.arguments[2])
        let ollamaPort=Int(CommandLine.arguments[3])!,studioPort=Int(CommandLine.arguments[4])!
        m.portEnvironment=["GLIMMER_API_PORTS":CommandLine.arguments[5],"OLLAMA_HOST":"http://localhost:\(ollamaPort)","LM_STUDIO_PORT":String(studioPort)]
        m.portHome=signals.appendingPathComponent(".home")
        let config=m.portHome.appendingPathComponent(".config/opencode/opencode.jsonc")
        try fm.createDirectory(at:config.deletingLastPathComponent(),withIntermediateDirectories:true)
        let before="""
        { // keep comments, names and other settings
          "providers":{"local":{"settings":{"baseURL":"http://127.0.0.1:\(ollamaPort)/v1"},"models":{"Tiny":{}}}},
        }
        """
        try Data(before.utf8).write(to:config)
        try checkPorts(signals)
        let file=try checkCatalog(in:signals)
        let studioTests=CommandLine.arguments.dropFirst(6).compactMap{Int($0)}
        try await checkAPIRoutes(signals,ports:studioTests)
        let studioProbe=Model()
        let known=[studioTests[3],studioTests[4],studioTests[5],studioTests[7],studioTests.last!]
        let (tags,_,ollamaCompat)=await studioProbe.probes.scan(studioTests,[],known)
        let replacements=Catalog.merge([],tags,nil,ollamaCompat)
        precondition(replacements.count==3 && replacements.allSatisfy{$0.backend == .compatible && $0.name=="other-model"})
        precondition(Set(replacements.compactMap(\.servicePort))==Set(studioTests.prefix(3)))
        let (_,native,compat)=await studioProbe.probes.scan([],studioTests,known)
        let fallback=Catalog.merge([],nil,native,compat)
        precondition(fallback.count==3 && fallback.allSatisfy{$0.backend == .compatible && $0.name=="other-model"})
        precondition(Set(fallback.compactMap(\.servicePort))==Set(studioTests.prefix(3)))
        studioProbe.models=fallback
        studioProbe.apply(fallback[0])
        studioProbe.start()
        for _ in 0..<100 where studioProbe.phase != .ready {try await Task.sleep(for:.milliseconds(50))}
        precondition(studioProbe.borrowed && studioProbe.phase == .ready && studioProbe.usage.rows.isEmpty)
        studioProbe.stop()
        for _ in 0..<100 where studioProbe.phase != .off {try await Task.sleep(for:.milliseconds(50))}
        precondition(studioProbe.phase == .off && studioProbe.error.isEmpty)
        print("Studio unsupported routes, empty list, authentication and borrowed service OK")
        let external=try OpenCodeUsage.read("local",path:signals.appendingPathComponent("test.db").path)
        let local=LocalModel(backend:.ollama,name:"local",path:"/a")
        let other=LocalModel(backend:.ollama,name:"local",path:"/b")
        let live=LocalModel(backend:.external,name:"local")
        let excluded=try OpenCodeUsage.read("local",path:signals.appendingPathComponent("test.db").path,before:1767441600000)
        precondition(excluded.isEmpty)
        let direct=UsageReport(external,period:2,selected:local,models:[local])
        precondition(direct.openCode.calls==2 && direct.local.total==90 && direct.total.speed==20)
        let copies=[local,other,live]
        let sameName=external+[
            UsageRow(day:"2026-01-01",model:"local",source:"chat",values:UsageCount(calls:3),modelID:local.usageID),
            UsageRow(day:"2026-01-01",model:"local",source:"lan",values:UsageCount(calls:7),modelID:other.usageID),
            UsageRow(day:"2026-01-01",model:"local",source:"chat",values:UsageCount(calls:1))]
        precondition((copies+[local]).map{UsageReport(sameName,period:2,selected:$0,models:copies).total.calls} == [3,7,2,3])
        precondition(UsageReport(sameName,period:2,selected:local,models:[local]).total.calls==6)
        precondition(UsageReport(sameName,period:2,selected:nil,models:copies).total.calls==0)
        precondition(m.usage.rows.isEmpty)
        try await checkUsageRefresh(signals.appendingPathComponent("test.db").path,defaults:m.preferences)
        var fixture=LocalModel(backend:.studio,name:"exact",maxContext:98000)
        m.preferences.set(98000.0/1024,forKey:"ctx."+fixture.id)
        m.apply(fixture)
        precondition(m.contextTokens==98000 && fixture.contexts==[8,16,32,64,98000.0/1024])
        fixture.maxContext=4096
        m.apply(fixture)
        precondition(m.contextTokens==4096 && fixture.contexts==[4])
        fixture.maxContext=nil
        m.apply(fixture)
        precondition(fixture.contexts==[8,16,32,64] && m.context==64)
        func wait(_ test:()->Bool) async throws {
            for _ in 0..<180 {
                if test(){return}
                if !m.error.isEmpty {throw Issue(m.error)}
                try await Task.sleep(nanoseconds:100_000_000)
            }
            throw Issue("timeout")
        }
        // A cached disk entry must reuse the exact live model, without launching an engine.
        m.base=signals
        try fm.createSymbolicLink(atPath:signals.appendingPathComponent("ollama").path,withDestinationPath:"/usr/bin/false")
        m.models=[file];m.apply(file);m.start();try await wait{m.phase == .ready}
        precondition(m.borrowed && m.actualContext==2048 && m.selected?.usageID==file.usageID)
        m.stop();try await wait{m.phase == .off}
        m.base=engine
        let fixturePath=m.portHome.appendingPathComponent("Models/auto-test")
        try fm.createDirectory(at:fixturePath,withIntermediateDirectories:true)
        let weight="8\0\0\0\0\0\0\0"+#"{"a":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#+"   x"
        for (name,value) in ["config.json":#"{"model_type":"glimmer_test_only"}"#,"tokenizer.json":"{}","model.safetensors":weight] {
            try Data(value.utf8).write(to:fixturePath.appendingPathComponent(name))
        }
        m.folders.append(signals.path)
        // Select a cached disk model while refresh is waiting on the old service.
        // The new list represents the selected file by its matching live endpoint.
        let initial=LocalModel(backend:.external,name:"qwen4:fixture",servicePort:ollamaPort)
        // /api/show advertises 128K, below the local file's 1M. Test a value supported by both.
        m.preferences.set(128.0,forKey:"ctx."+file.id)
        m.models=[initial,file];m.apply(initial)
        try Data().write(to:signals.appendingPathComponent("refresh-requested"))
        m.scan()
        try await wait{fm.fileExists(atPath:signals.appendingPathComponent("refresh").path)}
        m.select(file)
        m.setAutoConnect(true)
        precondition(m.preferences.string(forKey:"autoConnectModel")==file.id)
        precondition(m.context==128)
        try Data().write(to:signals.appendingPathComponent("refresh-continue"))
        try await wait{!m.scanning}
        precondition(!m.models.contains{$0.name=="auto-test"})
        precondition(m.selected?.backend == .external && m.selected?.usageID==file.usageID)
        precondition(m.selected?.verifiedRepository()==file.path)
        precondition(m.preferences.string(forKey:"autoConnectModel")==m.selected?.id)
        m.setAutoConnect(false)
        precondition(m.selected?.maxContext==131072 && m.context==128)
        m.preferences.set(64.0,forKey:m.selected!.contextKey)
        m.apply(file)
        precondition(m.context==64)
        m.apply(m.models.first{$0.usageID==file.usageID}!)
        precondition(m.selected?.capabilities?.contains("视觉")==true)
        print("Refresh follows the latest selection across a disk-to-service merge OK")
        let env=m.portHome.appendingPathComponent(".venvs/compatible")
        let server=env.appendingPathComponent("bin/mlx_lm.server")
        let module=env.appendingPathComponent("lib/python3.12/site-packages/mlx_lm/models/glimmer_test_only.py")
        try fm.createDirectory(at:server.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.createDirectory(at:module.deletingLastPathComponent(),withIntermediateDirectories:true)
        try Data("fixture".utf8).write(to:module)
        let fixtureScript="""
        #!/usr/bin/python3
        import http.server,json,sys
        if len(sys.argv)!=3: sys.exit(1)
        class Endpoint(http.server.BaseHTTPRequestHandler):
            def send(self,obj):
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps(obj).encode())
            def do_GET(self):
                self.send({'data':[{'id':sys.argv[1],'context_length':4096}]})
            def do_POST(self):
                body=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                assert body['model']==sys.argv[1]
                self.send({'choices':[{}],'usage':{'prompt_tokens':8,'completion_tokens':1}})
        with http.server.HTTPServer(('127.0.0.1',0),Endpoint) as server:
            open(sys.argv[2],'w').close()
            server.serve_forever()
        """
        try Data(fixtureScript.utf8).write(to:server)
        try fm.setAttributes([.posixPermissions:0o755],ofItemAtPath:server.path)
        let ready=signals.appendingPathComponent("mlx-ready")
        let listener=Process()
        listener.executableURL=URL(fileURLWithPath:"/usr/bin/python3")
        listener.arguments=[server.path,fixturePath.path,ready.path]
        listener.standardError=FileHandle.nullDevice
        try listener.run()
        defer {if listener.isRunning {listener.terminate()}}
        try await wait{fm.fileExists(atPath:ready.path)}
        m.scan();try await wait{!m.scanning}
        precondition(m.models.filter{$0.name=="auto-test"}.count==1 && !m.folders.contains(fixturePath.path))
        guard let diskMLX=m.models.first(where:{$0.backend == .mlx && $0.name=="auto-test"}),
              m.models.contains(where:{$0.apiEngine == .mlx && $0.name==fixturePath.path}) else{throw Issue("Missing test MLX listener")}
        try await wait{m.phase == .ready}
        precondition(m.borrowed && m.process==nil && m.chatName==fixturePath.path && m.actualContext==4096)
        precondition(m.selected?.id==diskMLX.id)
        m.stop();try await wait{m.phase == .off}
        precondition(listener.isRunning)
        listener.terminate();listener.waitUntilExit()
        m.apply(m.models.first{$0.usageID==file.usageID}!)
        m.scan();try await wait{!m.scanning}
        precondition(!m.models.contains{$0.name==fixturePath.path})
        print("Discovered MLX-LM test listener, matched exact directory without a second process and detached OK")
        let folderOnly=signals.appendingPathComponent("folder-only")
        try Data().write(to:folderOnly)
        let unrelated=URL(fileURLWithPath:CommandLine.arguments[1]).appendingPathComponent("added-later.gguf")
        try fm.copyItem(at:unrelated.deletingLastPathComponent().appendingPathComponent("Tiny.gguf"),to:unrelated)
        defer {try? fm.removeItem(at:unrelated)}
        m.scan(folder:signals.appendingPathComponent("manifests").path);try await wait{!m.scanning}
        precondition(m.models.filter{$0.name=="auto-test"}.count==1 && !m.models.contains{$0.name=="added-later"})
        precondition(m.selected?.verifiedRepository()==file.path && m.notice?.text.contains("此目录") != true)
        m.scan(folder:signals.path);try await wait{!m.scanning}
        precondition(m.models.filter{$0.name=="auto-test"}.count==1)
        precondition(!fm.fileExists(atPath:signals.appendingPathComponent("reprobed").path))
        try fm.removeItem(at:folderOnly)
        try fm.removeItem(at:server)
        m.scan(folder:fixturePath.path);try await wait{!m.scanning}
        precondition(!m.models.contains{$0.name=="auto-test"} && m.notice?.text.contains("此目录")==true)
        print("First scan, newly installed environment, manual folder and engine removal OK")
        precondition(m.models.filter{$0.usageID==file.usageID}.count==1)
        func rejectedSwitch(_ target:LocalModel,_ reason:String) async throws {
            let id=m.selected?.id,endpoint=m.endpoint
            m.select(target)
            try await wait{!m.error.isEmpty}
            precondition(m.notice?.text==reason && m.notice?.message==m.error)
            precondition(m.phase == .ready && m.selected?.id==id && m.endpoint==endpoint)
            let listing=try await m.json("/v1/models",at:endpoint)
            precondition((listing["data"] as? [Object])?.first?["id"] as? String==m.selected?.name)
            m.error=""
        }
        let cached=Model(preferences:m.preferences)
        cached.restoreSelection()
        precondition(cached.hasCatalog && cached.models==m.models && cached.selected==m.selected && !cached.scanning)
        let empty=Model()
        empty.preferences.set(Data("[]".utf8),forKey:"modelCatalog")
        empty.restoreSelection()
        precondition(!empty.hasCatalog)
        empty.preferences.set(true,forKey:"checkedModelEngines")
        empty.restoreSelection()
        precondition(!empty.hasCatalog)
        empty.preferences.set(m.preferences.integer(forKey:"modelCatalogVersion"),forKey:"modelCatalogVersion")
        empty.restoreSelection()
        precondition(empty.hasCatalog && empty.models.isEmpty && !empty.scanning)
        @MainActor func client(_ path:String,_ body:Object) async throws -> String {
            let req=try m.request(path,body,at:m.endpoint)
            let (data,res)=try await m.session.data(for:req)
            guard (res as? HTTPURLResponse)?.statusCode==200 else{throw Issue("client request failed")}
            return String(decoding:data,as:UTF8.self)
        }
        let api=m.models.first{$0.backend == .compatible && $0.name=="other-model"}!
        precondition(api.maxContext==8192)
        let attached=await m.addService(api.servicePort!)
        precondition(attached && m.models.filter{$0.id==api.id}.count==1)
        precondition(m.preferences.array(forKey:"apiPorts") as? [Int] == [api.servicePort!])
        m.portEnvironment["GLIMMER_API_PORTS"]=nil
        m.scan();try await wait{!m.scanning}
        precondition(m.models.contains{$0.id==api.id} && m.models.contains{$0.name=="added-later"})
        try fm.removeItem(at:unrelated)
        m.scan();try await wait{!m.scanning}
        precondition(!m.models.contains{$0.name=="added-later" || $0.name=="auto-test"})
        // First evidence can arrive after stop, or while looking at another model.
        let provisional=Model()
        provisional.portHome=signals.appendingPathComponent(".conversation-home")
        provisional.portEnvironment=["GLIMMER_API_PORTS":String(api.servicePort!)]
        func rescan()async throws {
            provisional.scan(observeRunning:false)
            try await wait{!provisional.scanning}
        }
        let sparse=signals.appendingPathComponent("api-sparse")
        let verified=signals.appendingPathComponent("api-verified")
        let replaced=signals.appendingPathComponent("api-replaced")
        try Data().write(to:sparse)
        try await rescan()
        provisional.apply(provisional.models.first{$0.id==api.id}!)
        provisional.draft="offline"
        provisional.turns=[["role":"user","content":"earlier"]]
        try fm.removeItem(at:sparse)
        try await rescan()
        precondition(provisional.draft=="offline" && provisional.selected?.size==1000000)
        provisional.apply(initial)
        try Data().write(to:verified)
        try await rescan()
        try Data().write(to:sparse)
        try await rescan()
        provisional.apply(provisional.models.first{$0.id==api.id})
        precondition(provisional.draft=="offline" && provisional.turns.first?["content"]=="earlier")
        try fm.removeItem(at:sparse)
        try Data().write(to:replaced)
        try await rescan()
        precondition(provisional.draft.isEmpty && provisional.turns.isEmpty)
        try fm.removeItem(at:replaced)
        try await rescan()
        precondition(provisional.draft=="offline" && provisional.turns.first?["content"]=="earlier")
        try fm.removeItem(at:verified)
        print("Offline service refresh retains provisional drafts across sparse and unselected scans OK")
        let studioInstance=signals.appendingPathComponent("studio-instance")
        let studioReplaced=signals.appendingPathComponent("studio-replaced")
        let studioOther=signals.appendingPathComponent("studio-other")
        try Data().write(to:studioInstance)
        provisional.portEnvironment=["LM_STUDIO_PORT":String(studioPort)]
        try await rescan()
        provisional.apply(provisional.models.first{$0.backend == .studio && $0.servicePort==studioPort}!)
        provisional.start()
        try await wait{provisional.phase == .ready}
        precondition(provisional.borrowed && provisional.actualContext==4096)
        provisional.draft="first"
        try Data().write(to:studioOther)
        try Data().write(to:studioReplaced)
        try await rescan()
        precondition(provisional.selected?.size==1500 && provisional.draft=="first")
        try fm.removeItem(at:studioOther)
        try await rescan()
        precondition(provisional.selected?.size==2700 && provisional.actualContext==2048 && provisional.draft.isEmpty)
        provisional.stop()
        try await wait{provisional.phase == .off}
        for marker in [studioReplaced,studioInstance] {try fm.removeItem(at:marker)}
        print("Live Studio replacement follows the connected instance only OK")
        // Interrupt an in-flight /api/show, then make sure its completion cannot undo launch.
        for name in ["refresh","refresh-continue"] {try fm.removeItem(at:signals.appendingPathComponent(name))}
        m.apply(initial)
        m.scan()
        try await wait{fm.fileExists(atPath:signals.appendingPathComponent("refresh").path)}
        m.select(api);m.start()
        precondition(!m.scanning)
        try Data().write(to:signals.appendingPathComponent("refresh-continue"))
        try await wait{m.phase == .ready}
        precondition(m.selected?.id==api.id)
        precondition(m.borrowed && m.port != api.servicePort && m.usage.rows.isEmpty && m.actualContext==8192)
        precondition(m.selected?.capabilities==["文本","视觉","工具"])
        let runningEndpoint=m.endpoint
        m.draft="old API draft"
        m.turns=[["role":"user","content":"old API prompt"]]
        precondition(m.selected?.manifestDigest==nil)
        try Data().write(to:signals.appendingPathComponent("api-verified"))
        for marker in ["api-limits","api-sparse"] {
            let flag=signals.appendingPathComponent(marker)
            try Data().write(to:flag)
            m.scan();try await wait{!m.scanning}
            try fm.removeItem(at:flag)
            precondition(m.borrowed && m.phase == .ready && m.endpoint==runningEndpoint && m.selected?.id==api.id)
            precondition(m.selected?.capabilities==["文本"] && m.context==4 && m.selected?.maxContext==4096)
            precondition(m.selected?.serviceContext==4096 && m.actualContext==4096)
            precondition(m.draft=="old API draft" && m.turns.first?["content"]=="old API prompt")
            precondition(ModelLibrary(m.preferences).restore()?.models.first{$0.id==api.id}==m.selected)
        }
        let priorKey=m.selected!.routingKey
        precondition(m.selected?.manifestDigest==String(repeating:"a",count:64))
        try Data().write(to:signals.appendingPathComponent("api-replaced"))
        m.scan();try await wait{!m.scanning}
        precondition(m.selected?.routingKey != priorKey && m.selected?.usageID==api.usageID)
        precondition(m.selected?.manifestDigest==String(repeating:"b",count:64) && m.selected?.capabilities==["文本","工具"])
        precondition(m.actualContext==16384 && m.context==16 && m.endpoint==runningEndpoint && m.borrowed)
        precondition(m.draft.isEmpty && m.turns.isEmpty)
        try fm.removeItem(at:signals.appendingPathComponent("api-replaced"))
        m.scan();try await wait{!m.scanning}
        precondition(m.draft=="old API draft" && m.turns.first?["content"]=="old API prompt")
        try Data().write(to:signals.appendingPathComponent("api-replaced"))
        m.scan();try await wait{!m.scanning}
        precondition(m.draft.isEmpty && m.turns.isEmpty)
        let stale=m.models.first{$0.backend == .ollama && $0.name=="local:b" && $0.path==file.path}!
        try Data("{}".utf8).write(to:URL(fileURLWithPath:stale.manifestPath!))
        precondition(stale.verifiedRepository()==nil)
        try await rejectedSwitch(stale,"模型清单或文件已变更 请刷新列表")
        try await rejectedSwitch(LocalModel(backend:.gguf,name:"missing",path:signals.appendingPathComponent("missing.gguf").path),
                                 "GGUF 文件异常 请刷新模型列表")
        _=try await client("/v1/chat/completions",["model":api.name,"messages":[["role":"user","content":"hello"]]])
        try await wait{!m.usage.rows.isEmpty}
        precondition(m.usage.rows.first?.values==UsageCount(calls:1,reported:1,input:12,output:2))
        m.stop();try await wait{m.phase == .off}
        var old=m.models.first{$0.backend == .external && $0.name=="qwen4:fixture"}!
        let lm=m.models.first{$0.backend == .studio && $0.name=="lm/fixture"}!
        let tiny=m.models.first{$0.backend == .gguf && $0.name=="Tiny"}!
        precondition(old.servicePort==ollamaPort && lm.servicePort==studioPort)
        func cancelDuring(_ model:LocalModel,_ stage:String)async throws {
            m.select(model);m.start()
            try await wait{fm.fileExists(atPath:signals.appendingPathComponent(stage).path)}
            m.stop()
            try Data().write(to:signals.appendingPathComponent(stage+"-continue"))
            try await wait{m.phase == .off}
            precondition(m.error.isEmpty)
        }
        try await cancelDuring(m.models.first{$0.name=="checking:fixture"}!,"checking")
        try await cancelDuring(lm,"loading")
        m.select(old)
        try await wait{m.selected?.maxContext==131072}
        precondition(m.selected?.contexts==[8,16,32,64,128])
        precondition(m.selected?.capabilities==["文本","视觉","工具","思考"])
        m.start();try await wait{m.phase == .ready}
        precondition(m.borrowed && m.actualContext==4096)
        m.testIdleDelay = .milliseconds(50)
        m.setIdleMinutes(5)
        m.setIdleEnabled(true)
        try await Task.sleep(for:.milliseconds(150))
        precondition(!m.sleeping && m.borrowed && m.phase == .ready)
        m.setIdleEnabled(false)
        _=try await m.json("/test/stop",at:"http://127.0.0.1:\(api.servicePort!)")
        try await rejectedSwitch(api,"未找到此模型 请检查本机 API 服务并刷新")
        print("Live disk borrowing, switch protection and notices for changed manifest, missing GGUF and stopped service OK")
        let partial=try await client("/api/chat",["model":old.name,"think":"high","messages":[["role":"user","content":"truncated-json"]]])
        precondition(partial.contains("partial"))
        let early=Task { @MainActor in
            try await client("/api/chat",["model":old.name,"think":"high","messages":[["role":"user","content":"early-done"]]])
        }
        defer {early.cancel()}
        try await wait{fm.fileExists(atPath:signals.appendingPathComponent("metered").path)}
        for _ in 0..<150 where !m.usage.rows.contains(where:{$0.modelID==old.usageID && $0.values.output==20}) {
            try await Task.sleep(for:.milliseconds(10))
        }
        let counted=m.usage.rows.contains{$0.modelID==old.usageID && $0.values.calls==1 && $0.values.output==20}
        try Data().write(to:signals.appendingPathComponent("metered-continue"))
        let result=try await early.value
        precondition(counted && result.contains("part") && result.contains("end"))
        print("Ollama JSON terminal usage before EOF and truncated single-frame exclusion OK")
        let callsBeforeEmpty=UsageReport(m.usage.rows,period:2,selected:old,models:m.models).total.calls
        for prompt in ["empty","blank"] {
            m.draft=prompt;m.send();try await wait{!m.generating}
            precondition(m.error=="未收到文本回复，请重试。" && m.draft==prompt && m.turns.isEmpty)
            precondition(UsageReport(m.usage.rows,period:2,selected:old,models:m.models).total.calls==callsBeforeEmpty)
        }
        m.draft="bad";m.send();m.draft="new";try await wait{!m.generating}
        precondition(m.error=="服务繁忙，请稍后重试。" && m.draft=="new" && m.turns.isEmpty)
        m.clearChat();m.error=""
        try Data().write(to:signals.appendingPathComponent("ollama-versioned"))
        m.scan();try await wait{!m.scanning}
        precondition(m.selected?.manifestDigest==String(repeating:"a",count:64))
        old=m.selected!
        m.draft="revision";m.send()
        try await wait{m.turns.last?["content"]=="old"}
        m.draft="old Ollama draft"
        let installed=signals.appendingPathComponent("ollama-replaced")
        let resident=signals.appendingPathComponent("ollama-resident")
        try Data().write(to:installed)
        m.scan();try await wait{!m.scanning}
        precondition(m.selected?.conversationID==old.conversationID && m.draft=="old Ollama draft")
        try Data().write(to:resident)
        m.scan();try await wait{!m.scanning}
        precondition(m.selected?.id==old.id && m.selected?.conversationID != old.conversationID)
        precondition(m.selected?.capabilities==["文本"] && m.selected?.badges.contains("Q4_K_M")==true)
        precondition(m.context==8 && m.actualContext==2048 && m.borrowed && m.turns.isEmpty && m.draft.isEmpty)
        m.draft="new Ollama draft"
        try Data().write(to:signals.appendingPathComponent("revision-continue"))
        try await wait{!m.generating}
        precondition(m.draft=="new Ollama draft" && m.turns.isEmpty)
        m.stop();try await wait{m.phase == .off}
        try fm.removeItem(at:resident)
        m.start()
        for _ in 0..<200 where m.phase != .off {try await Task.sleep(for:.milliseconds(10))}
        precondition(m.phase == .off && m.error.contains("驻留模型") && !m.loadedHere)
        try Data().write(to:resident)
        m.start();try await wait{m.phase == .ready}
        try fm.removeItem(at:installed)
        try fm.removeItem(at:resident)
        m.scan();try await wait{!m.scanning}
        precondition(m.draft=="old Ollama draft" && m.turns.last?["content"]=="old answer")
        precondition(m.selected?.conversationID==old.conversationID && m.actualContext==4096)
        m.clearChat()
        let full=(0..<100).map{["role":$0%2==0 ? "user":"assistant","content":String($0)]}
        m.turns=full
        m.draft="cancel";m.send();m.reply?.cancel();try await wait{!m.generating}
        precondition(m.error.isEmpty && m.turns==full && m.draft=="cancel")
        m.draft="pause-reply";m.send()
        try await wait{m.turns.last?["content"]=="initial"}
        precondition(m.turns.count==100 && m.turns.first==full[2])
        m.draft="unsent"
        m.stop()
        for _ in 0..<200 where m.phase != .off {try await Task.sleep(for:.milliseconds(10))}
        let stopped=m.phase == .off && !m.generating
        try Data().write(to:signals.appendingPathComponent("reply-continue"))
        precondition(stopped && m.turns.last?["content"]=="initial" && m.draft=="unsent")
        m.select(lm)
        precondition(m.turns.isEmpty && m.draft.isEmpty)
        m.select(old)
        precondition(m.turns.last?["content"]=="initial" && m.draft=="unsent")
        m.turns=[]
        m.start();try await wait{m.phase == .ready}
        print("Stopping a stalled stream preserves partial text and draft without leaking to another model OK")
        var updates=0
        let observation=m.$turns.sink{_ in updates+=1}
        m.draft="hello";m.send()
        try await wait{fm.fileExists(atPath:signals.appendingPathComponent("chat").path)}
        let requests=await m.session.allTasks.compactMap(\.currentRequest)
        precondition(requests.first{$0.url?.path=="/api/chat"}?.timeoutInterval==1200)
        try Data().write(to:signals.appendingPathComponent("chat-continue"))
        try await wait{!m.generating}
        observation.cancel()
        precondition(m.error.isEmpty && m.turns.count==2 && m.turns.last == ["role":"assistant","content":String(repeating:"答",count:256)])
        print("256 streamed chunks, including final flush:",updates,"history notifications")
        m.draft="incomplete";m.send();try await wait{!m.generating}
        precondition(m.error=="模型回复中断，请重试。" && m.turns.last?["content"]=="partial")
        m.select(lm);try await wait{m.selected==lm && m.phase == .ready}
        precondition(!m.borrowed && m.chatName=="test-instance" && m.contextTokens==4096)
        let studioAddress=m.endpoint
        m.setIdleMinutes(15)
        m.setIdleEnabled(true)
        try await wait{m.sleeping && !m.loadedHere}
        m.testIdleDelay = .seconds(60)
        m.draft="hello";m.send();try await wait{!m.generating}
        precondition(m.endpoint==studioAddress && !m.sleeping && m.loadedHere)
        precondition(m.error.isEmpty && m.turns.last?["content"]=="test-ok")
        m.setIdleEnabled(false)
        print("Borrowed Ollama stays loaded, managed Studio sleeps and resumes through the same address OK")
        m.draft="finish";m.send();try await wait{!m.generating}
        precondition(m.error.isEmpty && m.turns.last?["content"]=="finished")
        let externalStream=try await client("/v1/chat/completions",["model":lm.name,"messages":[["role":"user","content":"hello"]],"stream":true])
        precondition(externalStream.contains("test-ok") && !externalStream.contains("prompt_tokens"))
        try await wait{m.usage.rows.contains{$0.modelID==lm.usageID && $0.values.calls==3}}
        let persisted=UsageBook(m.preferences)
        let reports=[old,lm,old].map{UsageReport(persisted.rows,period:2,selected:$0,models:m.models)}
        // The completed pre-swap reply reported no tokens. It is still one local call.
        precondition(reports[0].total==UsageCount(calls:3,reported:2,input:60,output:40,cache:140,timedTokens:40,seconds:1))
        precondition(reports[1].total==UsageCount(calls:3,reported:2,input:20,output:10))
        precondition(reports[0].local.speed==40 && reports[1].local.speed==nil && reports[2].total==reports[0].total)
        for (prompt,answer) in [("ndjson","onetwo"),("pretty","ok")] {
            m.draft=prompt;m.send();try await wait{!m.generating}
            precondition(m.error.isEmpty && m.turns.last?["content"]==answer)
        }
        let afterJSON=UsageReport(m.usage.rows,period:2,selected:lm,models:m.models).total
        precondition(afterJSON.calls==5 && afterJSON.reported==4 && afterJSON.input==28 && afterJSON.output==13)
        print("Mislabeled NDJSON with trailing usage and pretty-printed JSON OK")
        let samples=try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Tests/reply-events.json"))) as! [String:[Object]]
        var recorded=0
        for (index,sample) in samples["chatReplies"]!.enumerated() {
            let answer=sample["answer"] as! String,prior=m.turns
            m.draft="reply-\(index)";m.send();try await wait{!m.generating}
            if answer.isEmpty {
                precondition(m.error=="未收到文本回复，请重试。" && m.turns==prior)
            }else{
                precondition(m.error.isEmpty && m.turns.last?["content"]==answer)
                recorded+=1
            }
            let row=UsageReport(m.usage.rows,period:2,selected:lm,models:m.models).total
            precondition(row.calls==afterJSON.calls+recorded && row.input==afterJSON.input+5*recorded && row.output==afterJSON.output+2*recorded)
        }
        let fixed=Date(timeIntervalSince1970:1767441600)
        let rows=[UsageRow(day:UsageRow.day(fixed),model:"a",source:"chat",values:UsageCount(calls:1)),
                  UsageRow(day:"2026-01-01",model:"a",source:"lan",values:UsageCount(calls:2)),
                  UsageRow(day:"2025-12-31",model:"a",source:"opencode",values:UsageCount(calls:4)),
                  UsageRow(day:UsageRow.day(fixed),model:"b",source:"chat",values:UsageCount(calls:8))]
        let a=LocalModel(backend:.ollama,name:"a")
        precondition([0,1,2].map{UsageReport(rows,period:$0,selected:a,models:[a],now:fixed).total.calls}==[1,3,7])
        print("Token split, cache, speed, incomplete responses, persistence and periods OK")
        m.error="" // Do not carry the last expected empty-reply error into unrelated scan waits.
        // The mock Ollama port also answers LM Studio discovery. The original endpoint is cached.
        m.portEnvironment["LM_STUDIO_PORT"]=String(ollamaPort)
        for _ in 0..<2 {
            m.scan();try await wait{!m.scanning}
            let rows=m.models.filter{$0.backend == .studio && $0.name==lm.name}
            precondition(rows.count==2 && Set(rows.compactMap(\.servicePort))==Set([studioPort,ollamaPort]))
            precondition(m.selected?.usageID==lm.usageID && m.selected?.servicePort==studioPort && m.endpoint==studioAddress)
            precondition(Set(rows.map(\.usageID)).count==2 && ModelLibrary(m.preferences).restore()?.models==m.models)
        }
        m.select(tiny);try await wait{m.selected==tiny && m.phase == .ready}
        precondition(m.port != ollamaPort)
        _=try await client("/v1/completions",["model":tiny.name,"prompt":"hello","max_tokens":1,"stream":false])
        try await wait{m.usage.rows.contains{$0.modelID==tiny.usageID}}
        precondition(m.usage.rows.first{$0.modelID==tiny.usageID}?.values.reported==1)
        let assigned=m.port
        let after=try String(contentsOf:config,encoding:.utf8)
        precondition(after==before.replacingOccurrences(of:":\(ollamaPort)/",with:":\(assigned)/"))
        m.stop();try await wait{m.phase == .off}
        precondition(m.port==assigned && m.preferences.integer(forKey:"enginePort")==assigned)
        let restored=Model(preferences:m.preferences)
        restored.portHome=m.portHome
        restored.restoreSelection()
        precondition(restored.port==assigned)
        print("borrowed Ollama, Studio load/chat/unload and conflict port OK")
        try await checkFirstRun(engine:engine,home:signals.appendingPathComponent(".test-home"))
    }
    @MainActor static func checkFirstRun(engine:URL,home:URL)async throws {
        let model=Model()
        model.base=engine
        model.portHome=home
        model.restoreSelection()
        precondition(!model.hasCatalog && model.folders.isEmpty)
        func wait(_ condition:()->Bool)async throws {
            for _ in 0..<400 {
                if !model.error.isEmpty {throw Issue(model.error)}
                if condition(){return}
                try await Task.sleep(for:.milliseconds(50))
            }
            throw Issue("Local engine test timed out")
        }
        model.scan()
        try await wait{!model.scanning}
        for (name,kind) in [("Tiny",Backend.gguf),("test-tiny:latest",.ollama)] {
            guard let item=model.models.first(where:{$0.backend==kind && $0.name==name}) else{throw Issue("Missing \(name)")}
            var stale=item
            if kind == .gguf {stale.modelName="obsolete";stale.maxContext=65536}
            model.select(stale)
            model.start()
            try await wait{model.phase == .ready}
            if kind == .gguf {
                precondition(model.selected?.modelName=="Glimmer fixture" && model.selected?.maxContext==8192)
                precondition(model.selected?.id==item.id && model.contextTokens<=8192)
                precondition(model.actualContext==8192)
            }
            precondition(!model.borrowed && model.process?.isRunning==true)
            let listing=try await model.json("/v1/models",at:model.endpoint)
            precondition((listing["data"] as? [Object])?.first?["id"] as? String==name)
            let body:Object=["model":name,"messages":[["role":"user","content":"hello"]],"max_tokens":1,"stream":false]
            let reply=try await model.json("/v1/chat/completions",body,at:model.endpoint)
            precondition((reply["choices"] as? [Object])?.isEmpty==false)
            try await wait{model.usage.rows.contains{$0.modelID==item.usageID}}
            let report=UsageReport(UsageBook(model.preferences).rows,period:2,selected:model.selected,models:model.models)
            let usage=reply["usage"] as? Object
            precondition(report.local.calls==1 && report.local.reported==1 && report.local.total>0 && report.lan.calls==0)
            precondition(report.local.total==usage?["total_tokens"] as? Int)
            print("First-run discovery, launch, client chat and persisted usage OK",name,report.local.total)
            model.stop()
            try await wait{model.phase == .off}
        }
        // An independently running server may restart on a new port without moving its usage.
        let name="Glimmer-Fixture-"+UUID().uuidString
        func serve(_ port:Int)async throws->Process {
            let p=Process()
            // This check specifically requires a discoverable external llama.cpp process.
            p.executableURL=URL(fileURLWithPath:ProcessInfo.processInfo.environment["HALO_TEST_ENGINE"]!).appendingPathComponent("lib/ollama/llama-server")
            p.arguments=["--offline","--host","127.0.0.1","--port",String(port),"-m",home.appendingPathComponent("Models/本机 测试/Tiny.gguf").path,"--alias",name,"-c","1024"]
            p.standardOutput=FileHandle.nullDevice;p.standardError=FileHandle.nullDevice
            try p.run()
            for _ in 0..<100 where p.isRunning {
                if (try? await model.json("/v1/models",at:"http://127.0.0.1:\(port)",timeout:1)) != nil {return p}
                try await Task.sleep(for:.milliseconds(50))
            }
            if p.isRunning {p.terminate()}
            throw Issue("Test server did not start")
        }
        let first=try freePort(11601)
        let original=try await serve(first)
        defer {if original.isRunning {original.terminate()}}
        // The cached scan predates this process. Starting the file must not allocate it twice.
        guard let cached=model.models.first(where:{$0.backend == .gguf && $0.name=="Tiny"}) else{throw Issue("Missing cached GGUF")}
        model.select(cached)
        model.start();try await wait{model.phase == .ready}
        let reused=model.borrowed && model.process==nil && model.chatName==name && model.actualContext==1024
        model.stop();try await wait{model.phase == .off}
        guard reused,original.isRunning else{throw Issue("Duplicate GGUF after a cache-only launch")}
        print("Running llama.cpp appeared after the scan and was reused without a duplicate load")
        model.scan();try await wait{!model.scanning}
        guard let automatic=model.models.first(where:{$0.apiEngine == .llama && $0.name==name}) else{throw Issue("No automatic llama.cpp endpoint")}
        guard let disk=model.models.first(where:{$0.backend == .gguf && $0.name=="Tiny"}) else{throw Issue("Missing GGUF")}
        let earlier=model.usage.rows.filter{$0.modelID==disk.usageID}.reduce(0){$0+$1.values.calls}
        try await wait{model.phase == .ready}
        precondition(model.borrowed && model.process==nil && model.chatName==name && model.actualContext==1024)
        precondition(model.selected?.id==disk.id && model.selected?.servicePort==nil)
        _=try await model.json("/v1/chat/completions",["model":disk.name,"messages":[["role":"user","content":"hello"]],"max_tokens":1],at:model.endpoint)
        try await wait{model.usage.rows.filter{$0.modelID==disk.usageID}.reduce(0){$0+$1.values.calls}>earlier}
        model.stop();try await wait{model.phase == .off}
        precondition(original.isRunning)
        print("Disk GGUF matched the running llama.cpp path, alias, context, usage and safe disconnect OK")
        model.select(automatic)
        original.terminate();original.waitUntilExit()
        let second=try freePort(11602,excluding:first)
        let replacement=try await serve(second)
        defer {if replacement.isRunning {replacement.terminate()}}
        model.start();try await wait{model.phase == .ready}
        precondition(model.selected?.servicePort==second && model.selected?.id==automatic.id && model.port != second)
        precondition(model.actualContext==1024)
        _=try await model.json("/v1/chat/completions",["model":name,"messages":[["role":"user","content":"hello"]],"max_tokens":1],at:model.endpoint)
        try await wait{model.usage.rows.contains{$0.modelID==automatic.usageID && $0.values.total>0}}
        model.stop();try await wait{model.phase == .off}
        precondition(replacement.isRunning)
        print("Automatic llama.cpp listener, safe port change and metered local client OK")
        model.select(disk)
        try await wait{model.phase == .ready}
        precondition(model.borrowed && model.controlledService==nil && model.process==nil)
        replacement.terminate()
        try await wait{model.phase == .off}
        precondition(model.selected?.id==disk.id)
        print("Picker reattached the matching file and detected the external worker exiting OK")
    }
}
