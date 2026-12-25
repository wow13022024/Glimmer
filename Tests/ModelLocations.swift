// cat macOS/Catalog.swift Tests/ModelLocations.swift | swift -
// GGUF v3 with one string-valued architecture field.
private func ggufFixture(_ arch:String="llama")->String {
    func number(_ n:Int,_ width:Int=8)->String {String(UnicodeScalar(n)!)+String(repeating:"\0",count:width-1)}
    let key="general.architecture"
    let header="GGUF"+number(3,4)+number(1)+number(1)
    return header+number(key.utf8.count)+key+number(8,4)+number(arch.utf8.count)+arch
}
func checkModelLocations() throws {
    let base=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let user=base.appendingPathComponent("home")
    defer {try? fm.removeItem(at:base)}
    func write(_ file:URL,_ text:String=ggufFixture()) throws {
        try fm.createDirectory(at:file.deletingLastPathComponent(),withIntermediateDirectories:true)
        try Data(text.utf8).write(to:file)
    }
    let studio=base.appendingPathComponent("custom path/organization/llama")
    try write(studio.appendingPathComponent("studio.gguf"))
    let first=studio.appendingPathComponent("draft-00001-of-00002.gguf")
    let second=studio.appendingPathComponent("draft-00002-of-00002.gguf")
    try write(first)
    try write(studio.appendingPathComponent("truncated.gguf"),"GGUF")
    try write(studio.appendingPathComponent("not-llm.gguf"),ggufFixture("clip"))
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
        try write(blob,name=="config.json" ? #"{"model_type":"llama","architectures":["LlamaForCausalLM"]}"#:"test")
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
        try write(path.appendingPathComponent("model.safetensors"))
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
    try write(weight)
    try write(ollama.appendingPathComponent("manifests/registry.ollama.ai/library/test/latest"),
              #"{"layers":[{"mediaType":"application/vnd.ollama.image.model","size":\#(ggufFixture().utf8.count),"digest":"sha256:\#(hash)"}]}"#)
    let env=["HF_HOME":base.appendingPathComponent("hub-cache").path,"LLAMA_ARG_MODEL":llama.path,"MODELSCOPE_CACHE":cloud.path]
    func scan()->[LocalModel] {Catalog.files([],environment:env,userHome:user,useIndex:false)}
    let models=scan()
    let names=models.map(\.name).sorted()
    precondition(names==["Llama","file","single","studio","test:latest","unindexed"],"\(names)")
    precondition(models.first{$0.backend == .mlx}?.mlxType=="llama")
    let after=try Data(contentsOf:db)
    precondition(original==after)
    let cached=models.first{$0.backend == .ollama}!
    try write(weight,String(repeating:"X",count:ggufFixture().utf8.count))
    precondition(cached.verifiedRepository()==nil && !scan().contains{$0.backend == .ollama})
    try write(weight)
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
    try fm.removeItem(at:second)
    precondition(!Catalog.validGGUF(split))
    try fm.removeItem(at:llama)
    precondition(scan().count==models.count-1)
    print("Custom LM Studio, Ollama, llama.cpp, HF snapshot, home discovery, aliases, exclusions and refresh OK")
}
try checkModelLocations()

// Optional live check on an indexed Mac: cat macOS/Catalog.swift Tests/ModelLocations.swift | GLIMMER_TEST_SPOTLIGHT=1 swift -
func checkSpotlightLocations() throws {
    let dir=URL(fileURLWithPath:"/Users/Shared").appendingPathComponent(UUID().uuidString)
    try fm.createDirectory(at:dir,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    defer {try? fm.removeItem(at:dir)}
    for (name,contents) in ["test.gguf":ggufFixture(),"model.safetensors":"test","tokenizer.json":"test",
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
