// cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift Tests/ModelLocations.swift | swift -
// 56-byte safetensors header and one U8 weight.
private let mlxWeightFixture="8\0\0\0\0\0\0\0"+#"{"a":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}"#+"   x"
// GGUF v3 fixture with short text fields and optional uint16 split metadata.
private func ggufFixture(_ arch:String="llama",title:String?=nil,split:(Int,Int)?=nil,tensors:Int=1,format:Int?=nil,
                         type:Int=0,elements:Int=1,alignment:Int=32,start:Int=0,payload:Int=4,contexts:[(String,Int)]=[],tags:[String]=[])->String {
    func number(_ n:Int,_ width:Int=8)->String {String(UnicodeScalar(n)!)+String(repeating:"\0",count:width-1)}
    func string(_ value:String)->String {number(value.utf8.count)+value}
    var fields=[String]()
    for (key,n) in contexts {fields.append(string(key+".context_length")+number(4,4)+number(n,4))}
    if !arch.isEmpty {fields.append(string("general.architecture")+number(8,4)+string(arch))}
    if let title {fields.append(string("general.name")+number(8,4)+string(title))}
    if let format {fields.append(string("general.file_type")+number(4,4)+number(format,4))}
    if !tags.isEmpty {
        let array=number(8,4)+number(tags.count)+tags.map(string).joined()
        fields.append(string("general.tags")+number(9,4)+array)
    }
    if alignment != 32 {fields.append(string("general.alignment")+number(4,4)+number(alignment,4))}
    if let (part,total)=split {
        fields.append(string("split.no")+number(2,4)+number(part,2))
        fields.append(string("split.count")+number(2,4)+number(total,2))
    }
    let header="GGUF"+number(3,4)+number(tensors)+number(fields.count)+fields.joined()
    let descriptor=string("a")+number(1,4)+number(elements)+number(type,4)+number(start)
    let padding=(alignment-(header.utf8.count+descriptor.utf8.count)%alignment)%alignment
    // Keep the metadata-only variant the same size to exercise cached-volume revalidation.
    let info=tensors==0 ? String(repeating:"\0",count:descriptor.utf8.count):descriptor
    return header+info+String(repeating:"\0",count:padding+payload)
}
func checkModelLocations() throws {
    let base=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let user=base.appendingPathComponent("home")
    defer {try? fm.removeItem(at:base)}
    func write(_ file:URL,_ text:String=ggufFixture()) throws {
        try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
        try Data(text.utf8).write(to:file)
    }
    let probe=base.appendingPathComponent("probe.gguf")
    let library=base.appendingPathComponent("手动添加")
    let hidden=library.appendingPathComponent(".cache/hub")
    let regular=library.appendingPathComponent("普通")
    try write(hidden.appendingPathComponent("z.gguf"))
    try write(regular.appendingPathComponent("a.gguf"))
    func manual(_ folder:URL)->[LocalModel] {
        Catalog.files([folder.path],defaults:false,environment:[:],userHome:user,useIndex:false)
    }
    let visible=manual(library),privateModels=manual(hidden)
    precondition(visible.map(\.name)==["a"] && privateModels.map(\.name)==["z"])
    let both=visible+privateModels
    precondition(Catalog.excluding(library.path,from:both)==privateModels)
    precondition(Catalog.excluding(library.path,from:both,keeping:[hidden.path,regular.path])==both)
    precondition(Catalog.excluding(regular.path,from:both,keeping:[library.path])==both)
    precondition(Catalog.excluding(hidden.path,from:both,keeping:[library.path])==visible)
    precondition(fm.fileExists(atPath:hidden.appendingPathComponent("z.gguf").path))
    func accepted(_ contents:String)throws->Bool {
        try write(probe,contents)
        return Catalog.validGGUF(LocalModel(backend:.gguf,name:"probe",path:probe.path))
    }
    for full in [ggufFixture(elements:16,payload:64),ggufFixture(type:2,elements:32,alignment:64,start:64,payload:82)] {
        let valid=try accepted(full),truncated=try accepted(String(full.dropLast()))
        precondition(valid && !truncated)
    }
    let unknown=try accepted(ggufFixture(type:77,elements:64))
    let pastEnd=try accepted(ggufFixture(type:77,start:32))
    precondition(unknown && !pastEnd)
    try write(probe,ggufFixture(contexts:[("llama",96),("vision",64)]))
    let lateArch=LocalModel(backend:.gguf,name:"probe",path:probe.path)
    precondition(Catalog.inspectedGGUF(lateArch)?.maxContext==96)
    try write(probe,ggufFixture(title:"llama.cpp"))
    let named=Catalog.inspectedGGUF(.init(backend:.gguf,name:"DeepSeek-R1-Distill",path:probe.path))
    precondition(named?.name=="DeepSeek-R1-Distill" && named?.modelName==nil)
    try write(probe,ggufFixture("qwen3",title:"Qwen3 Embedding 4B"))
    precondition(manual(probe).isEmpty)
    try write(probe,ggufFixture("qwen3",title:"Qwen3 4B Instruct"))
    precondition(manual(probe).first?.modelName=="Qwen3 4B Instruct")
    let emptyEngine=base.appendingPathComponent("mlx_lm")
    try write(emptyEngine.appendingPathComponent("mlx_lm.server"),"#!/bin/sh")
    try write(emptyEngine.appendingPathComponent("config.json"),#"{"model_type":"llama"}"#)
    precondition(manual(emptyEngine).isEmpty)
    try write(probe,ggufFixture(title:"Qwen4 35B Uncensored",format:15))
    let variant=Catalog.inspectedGGUF(.init(backend:.gguf,name:"qwen4-35b-a3b-abliterated",path:probe.path))!
    precondition(variant.title=="Qwen4 35B-A3B" && variant.badges==["GGUF","Q4_K_M","ABLITERATED"])
    try write(probe,ggufFixture(contexts:[("vision",64)]))
    precondition(Catalog.inspectedGGUF(lateArch)?.maxContext==nil)
    let studio=base.appendingPathComponent("custom path/organization/llama")
    try write(studio.appendingPathComponent("studio.gguf"))
    let first=studio.appendingPathComponent("draft-00001-of-00002.gguf")
    let second=studio.appendingPathComponent("draft-00002-of-00002.gguf")
    try write(first)
    try write(studio.appendingPathComponent("truncated.gguf"),"GGUF")
    try write(studio.appendingPathComponent("empty.gguf"),ggufFixture(tensors:0))
    try write(studio.appendingPathComponent("not-llm.gguf"),ggufFixture("clip"))
    try write(studio.appendingPathComponent("Qwen-speed-projection.gguf"))
    try write(studio.appendingPathComponent("projector.gguf"))
    try write(studio.appendingPathComponent("Qwen3-Embedding-8B-Q4_K_M.gguf"),ggufFixture("qwen3"))
    try write(studio.appendingPathComponent("qwen4-mtp-q4_k_m.gguf"))
    try write(studio.appendingPathComponent("Llama-lora-adapter.gguf"))
    let trunk=studio.appendingPathComponent("prepared/UD-Q4_K_XL/trunk40.gguf")
    try write(trunk)
    for name in ["metal/compact/Compact.gguf","mtp/mtp-q2_0.gguf","Qwen4-35B-A3B-PLE-Q4.gguf","Qwen4-35B-A3B-PLE-Q8_0.gguf"] {
        try write(studio.appendingPathComponent(name))
    }
    let partial=Catalog.inventory([trunk.deletingLastPathComponent().path],defaults:false,environment:[:],userHome:user,useIndex:false)
    precondition(partial.models.isEmpty && partial.missingStrata)
    try fm.createSymbolicLink(at:studio.appendingPathComponent("alias.gguf"),withDestinationURL:trunk)
    try write(user.appendingPathComponent(".lmstudio/settings.json"),#"{"downloadsFolder":"\#(studio.path)"}"#)
    try write(user.appendingPathComponent("离线模型/qwen/file.gguf"))
    try write(user.appendingPathComponent("unindexed.gguf"))
    let llama=base.appendingPathComponent("outside/single.gguf")
    try write(llama)
    let cloud=user.appendingPathComponent("Library/CloudStorage/LLM")
    try write(cloud.appendingPathComponent("cloud.gguf"))
    try write(user.appendingPathComponent("Models/Package.app/Contents/ignored.gguf"))
    let hf=base.appendingPathComponent("hub-cache/hub/models--org--Llama")
    let snapshot=hf.appendingPathComponent("snapshots/abc")
    try fm.createDirectory(at:snapshot,withIntermediateDirectories:true)
    for name in ["config.json","tokenizer.json","model.safetensors"] {
        let blob=hf.appendingPathComponent("blobs/"+name+".blob")
        try write(blob,name=="config.json" ? #"{"model_type":"llama","architectures":["LlamaForCausalLM"]}"#:
                  name=="model.safetensors" ? mlxWeightFixture : "{}")
        try fm.createSymbolicLink(at:snapshot.appendingPathComponent(name),withDestinationURL:blob)
    }
    for (folder,config) in [
        "embed":#"{"model_type":"llama","architectures":["LlamaForSequenceClassification"]}"#,
        "custom":#"{"model_type":"llama","model_file":"custom.py"}"#,
        "awq":#"{"model_type":"llama","quantization_config":{"quant_method":"awq","bits":4}}"#,
        "gptq":#"{"model_type":"llama","quantization_config":{"quant_method":"gptq","bits":4}}"#,
        "fp4":#"{"model_type":"llama","quantization_config":{"quant_method":"bitsandbytes","bits":4}}"#,
        "fp8":#"{"model_type":"llama","quantization_config":{"quant_method":"compressed-tensors","format":"float-quantized"}}"#
    ] {
        let path=user.appendingPathComponent("Models/"+folder)
        try write(path.appendingPathComponent("config.json"),config)
        try write(path.appendingPathComponent("tokenizer.json"))
        try write(path.appendingPathComponent("model.safetensors"),mlxWeightFixture)
    }
    let ollama=base.appendingPathComponent("relocated")
    let db=user.appendingPathComponent("Library/Application Support/Ollama/db.sqlite")
    try fm.createDirectory(at:db.deletingLastPathComponent(),withIntermediateDirectories:true)
    var conn:OpaquePointer?
    precondition(sqlite3_open(db.path,&conn)==SQLITE_OK)
    let sql="CREATE TABLE settings (id INTEGER, models TEXT); INSERT INTO settings VALUES(1,'\(ollama.path)');"
    precondition(sqlite3_exec(conn,sql,nil,nil,nil)==SQLITE_OK)
    sqlite3_close(conn)
    let original=try Data(contentsOf:db)
    let hash=String(repeating:"a",count:64)
    let weight=ollama.appendingPathComponent("blobs/sha256-"+hash)
    let shared=ggufFixture(title:"Qwen3-Instruct",format:15,contexts:[("llama",96)],tags:["uncensored","user/Q8_0","trial NVFP4"])
    try write(weight,shared)
    try write(ollama.appendingPathComponent("manifests/registry.ollama.ai/library/test/latest"),
              #"{"layers":[{"mediaType":"application/vnd.ollama.image.model","size":\#(shared.utf8.count),"digest":"sha256:\#(hash)"}]}"#)
    let env=["HF_HOME":base.appendingPathComponent("hub-cache").path,"LLAMA_ARG_MODEL":llama.path,"MODELSCOPE_CACHE":cloud.path]
    func scan()->[LocalModel] {Catalog.files([],environment:env,userHome:user,useIndex:false)}
    let models=scan()
    let names=models.map(\.name).sorted()
    precondition(names==["Llama","file","single","studio","test:latest","unindexed"],"\(names)")
    precondition(models.first{$0.backend == .mlx}?.mlxType=="llama")
    let after=try Data(contentsOf:db)
    precondition(original==after)
    let cached=models.first{$0.backend == .ollama}!
    let manifests=ollama.appendingPathComponent("manifests").path
    precondition(Catalog.excluding(ollama.path,from:[cached],keeping:[manifests])==[cached])
    precondition(Catalog.excluding(manifests,from:[cached]).isEmpty)
    // Aliases share GGUF metadata, never the manifest's capabilities or launch identity.
    let tags=ollama.appendingPathComponent("manifests/registry.ollama.ai/library/alias")
    let config=String(repeating:"b",count:64)
    try write(ollama.appendingPathComponent("blobs/sha256-"+config),#"{"capabilities":["completion","vision"]}"#)
    for i in 0...8 {
        let bytes=shared.utf8.count+(i==8 ? 1:0)
        try write(tags.appendingPathComponent("vision\(i)"),
                  #"{"config":{"digest":"sha256:\#(config)"},"layers":[{"mediaType":"application/vnd.ollama.image.model","size":\#(bytes),"digest":"sha256:\#(hash)"}]}"#)
    }
    let auxiliary=tags.deletingLastPathComponent().appendingPathComponent("mmproj-F16.gguf")
    try write(auxiliary.appendingPathComponent("latest"),
              #"{"config":{"digest":"sha256:\#(config)"},"layers":[{"mediaType":"application/vnd.ollama.image.model","size":\#(shared.utf8.count),"digest":"sha256:\#(hash)"}]}"#)
    let aliases=manual(ollama)
    precondition(aliases.count==9 && Set(aliases.map(\.id)).count==9)
    precondition(aliases.allSatisfy{$0.maxContext==96})
    precondition(aliases.allSatisfy{$0.badges==["Ollama","GGUF","Q4_K_M","ABLITERATED"]})
    precondition(aliases.allSatisfy{($0.capabilities?.contains("视觉")==true)==($0.name != "test:latest")})
    try write(weight,shared.replacingOccurrences(of:"Qwen3-Instruct",with:"Qwen3-Reranker"))
    precondition(cached.verifiedRepository()==nil && manual(ollama).isEmpty)
    try write(weight,String(repeating:"X",count:shared.utf8.count))
    precondition(cached.verifiedRepository()==nil && !scan().contains{$0.backend == .ollama})
    try fm.removeItem(at:tags)
    try fm.removeItem(at:auxiliary)
    try write(weight,shared)
    try fm.removeItem(at:db)
    try write(db.deletingLastPathComponent().appendingPathComponent("config.json"),#"{"settings":{"Models":"\#(ollama.path)"}}"#)
    precondition(scan().contains{$0.id==cached.id})
    try fm.createSymbolicLink(at:user.appendingPathComponent(".lmstudio/models"),withDestinationURL:studio)
    precondition(scan().count==models.count)
    precondition(Catalog.files([studio.path],defaults:false,environment:env,userHome:user).map(\.name)==["studio"])
    precondition(Catalog.files([ollama.appendingPathComponent("manifests").path],defaults:false).map(\.name)==["test:latest"])
    try write(second)
    let split=scan().first{$0.name=="draft-00001-of-00002"}!
    precondition(split.size==Int64(ggufFixture().utf8.count)*2 && Catalog.validGGUF(split))
    precondition(split.title=="draft")
    let headers=Catalog.SwitchHeaders()
    precondition(Catalog.inspectedGGUF(split,headers:headers) != nil)
    try write(first,ggufFixture("qwen3"))
    precondition(Catalog.inspectedGGUF(split,headers:headers)==nil && !Catalog.validGGUF(split))
    try write(first,ggufFixture(split:(0,2)))
    try write(second,ggufFixture("",split:(1,2)))
    let verified=scan().first{$0.id==split.id}!
    precondition(Catalog.validGGUF(verified))
    try write(second,ggufFixture("",split:(1,2),elements:16))
    precondition(!Catalog.validGGUF(verified) && !scan().contains{$0.id==split.id})
    try write(second,ggufFixture("",split:(1,2)))
    try write(first,ggufFixture(split:(0,2),tensors:0))
    precondition(Catalog.validGGUF(verified))
    try write(second,ggufFixture("",split:(1,2),tensors:0))
    precondition(!Catalog.validGGUF(verified))
    for wrong in [(0,2),(1,3)] {
        try write(second,ggufFixture("",split:wrong))
        precondition(!Catalog.validGGUF(verified) && !scan().contains{$0.id==split.id})
    }
    try write(first,ggufFixture(split:(0,3)))
    try write(second,ggufFixture("",split:(1,2)))
    precondition(!Catalog.validGGUF(verified))
    try fm.removeItem(at:second)
    precondition(!Catalog.validGGUF(split))
    try fm.removeItem(at:llama)
    precondition(scan().count==models.count-1)
    let renamed=user.appendingPathComponent("Library/Application Support/Jan/data/llamacpp/models/vendor/file-UD-Q4_K_XL.gguf")
    try write(renamed,ggufFixture(title:"qwen4-35b-a3b",split:(0,0),format:15))
    let item=scan().first{$0.name=="file-UD-Q4_K_XL"}!
    precondition(item.title=="Qwen4 35B-A3B" && item.badges==["GGUF","UD-Q4_K_XL"])
    let old=LocalModel(backend:.gguf,name:item.name,path:item.path)
    precondition(old.id==item.id && old.usageID==item.usageID)
    let anonymous=renamed.deletingLastPathComponent().appendingPathComponent("weights.gguf")
    try write(anonymous,ggufFixture(title:"HY4-Flash",format:15))
    let tagged=scan().first{$0.name=="weights"}!
    precondition(tagged.title=="HY4-Flash" && tagged.badges==["GGUF","Q4_K_M"])
    try write(renamed,ggufFixture(title:"qwen4-32b-a2b",split:(0,0),format:15))
    precondition(Catalog.inspectedGGUF(item)?.title=="Qwen4 32B-A2B")
    try write(renamed,ggufFixture(title:"name\nsecond"))
    precondition(scan().first{$0.id==item.id}?.title=="file")
    try write(renamed,ggufFixture(split:(0,2)))
    precondition(!scan().contains{$0.id==item.id})
    try write(user.appendingPathComponent(".config/strata/settings.json"),#"{"data_dir":"~/custom/Strata library"}"#)
    try write(user.appendingPathComponent("custom/Strata library/models/local.gguf"))
    try write(user.appendingPathComponent("custom/Strata library/components/ignored.gguf"))
    let catalog=scan()
    precondition(catalog.contains{$0.name=="local"} && !catalog.contains{$0.name=="ignored"})
    try write(user.appendingPathComponent("custom/other file.gguf"))
    let configured=Catalog.files([],environment:["LLAMA_ARG_MODEL":"  \"~/custom/other file.gguf\"  "],userHome:user,useIndex:false)
    precondition(configured.filter{$0.name=="other file"}.count==1)
    try write(user.appendingPathComponent("custom/caches/hub/org/relocated.gguf"))
    let customCache=Catalog.files([],environment:["HF_HOME":"${HOME}/custom/caches"],userHome:user,useIndex:false)
    precondition(customCache.contains{$0.name=="relocated"})
    print("Custom LM Studio, Ollama, llama.cpp, HF snapshot, home discovery, aliases, exclusions and refresh OK")
}
try checkModelLocations()

func checkForkKeys() throws {
    let user=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer {try? fm.removeItem(at:user)}
    for backend in [Backend.polyStrata,.projectMaya] {
        let poly=backend == .polyStrata,prefix=poly ? "strata-":"maya-"
        let root=user.appendingPathComponent(poly ? "PolyStrata/terminal":"project-maya")
        func put(_ file:String,_ text:String="test")throws {
            let path=root.appendingPathComponent(file)
            try fm.createDirectory(at:path.deletingLastPathComponent(),withIntermediateDirectories:true)
            try Data(text.utf8).write(to:path)
        }
        func key(_ port:Int=8080,_ env:[String:String]=[:])->String? {
            StrataProfile.configuredKey(backend,port:port,environment:env,userHome:user)
        }
        let file=prefix+"demo.json",extra=prefix+"second.json"
        try put(file,#"{"api_key":" first,second","port":8080,"host":"0.0.0.0"}"#)
        precondition(key()==nil)
        try put("serve/server.py")
        try put(".venv/bin/python")
        try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:root.appendingPathComponent(".venv/bin/python").path)
        try put(prefix+"demo.shared-settings.json",#"{"api_key":"unused"}"#)
        try put(extra,#"{"api_key":"other","host":"192.0.2.1"}"#)
        precondition(key()=="first" && key(8081)==nil)
        try put(extra,#"{"api_key":"other"}"#)
        precondition(key()==nil)
        try put(extra,#"{"port":8080}"#)
        precondition(key()==nil)
        try put(extra,#"{"port":8082,"api_key":["a,b","c"]}"#)
        precondition(key(8082)=="a,b")
        try put(file,#"{"api_key":"bad\r\nheader"}"#)
        precondition(key()==nil)
        if poly {
            try put(file,#"{"api_key":"none"}"#)
            precondition(key()==nil)
        }
        let moved=user.appendingPathComponent("Models/"+prefix+"fork")
        try fm.createDirectory(at:moved.deletingLastPathComponent(),withIntermediateDirectories:true)
        try fm.moveItem(at:poly ? root.deletingLastPathComponent():root,to:moved)
        precondition(key(8082,[poly ? "POLYSTRATA_HOME":"PROJECT_MAYA_HOME":moved.path])==nil)
    }
    print("PolyStrata and Maya local key isolation and port conflicts OK")
}
try checkForkKeys()

// Optional live check on an indexed Mac: cat macOS/Catalog.swift macOS/ModelDisplay.swift macOS/Strata.swift macOS/ImageModels.swift macOS/InferSSD.swift Tests/ModelLocations.swift | GLIMMER_TEST_SPOTLIGHT=1 swift -
func checkSpotlightLocations() throws {
    let dir=URL(fileURLWithPath:"/Users/Shared").appendingPathComponent(UUID().uuidString)
    try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    defer {try? fm.removeItem(at:dir)}
    for (name,contents) in ["test.gguf":ggufFixture(),"model.safetensors":mlxWeightFixture,"tokenizer.json":"test",
                            "config.json":#"{"model_type":"llama","architectures":["LlamaForCausalLM"]}"#] {
        try Data(contents.utf8).write(to:dir.appendingPathComponent(name))
    }
    func hits(_ paths:[String])->[Backend] {
        Catalog.files(paths,environment:[:],userHome:dir.appendingPathComponent("unused"))
            .filter{$0.path.hasPrefix(dir.path)}.map(\.backend)
    }
    for _ in 1...20 {
        Thread.sleep(forTimeInterval:0.5)
        let models=hits([])
        if models.count==2 && models.contains(.mlx) && models.contains(.gguf) {
            precondition(hits([dir.path]).count==2)
            print("Live Spotlight-only discovery and deduplication with explicit roots OK")
            return
        }
    }
    throw Issue("Spotlight did not find both models within 10 seconds")
}
if ProcessInfo.processInfo.environment["GLIMMER_TEST_SPOTLIGHT"]=="1" {try checkSpotlightLocations()}
