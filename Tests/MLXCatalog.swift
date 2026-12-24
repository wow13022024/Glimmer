// cat macOS/Catalog.swift Tests/MLXCatalog.swift | swift -
func checkMLXCatalog() throws {
    for row in try JSONSerialization.jsonObject(with:Data(contentsOf:URL(fileURLWithPath:"Tests/model-titles.json"))) as! [[Any]] {
        let model=LocalModel(backend:.mlx,name:row[0] as! String)
        let title=model.displayTitle(row[1] as! [String])
        precondition(title==row[2] as! String,"\(model.name) → \(title)")
    }
    let quantized=LocalModel(backend:.mlx,name:"qwen4-35b-a3b-mlx-4bit",notes:["4bit"])
    let service=LocalModel(backend:.ollama,name:"qwen4:35b-a3b-dflash2-nvfp4")
    precondition(quantized.title=="Qwen4 35B-A3B" && quantized.title==service.title)
    precondition(quantized.badges==["MLX","4bit"] && service.badges==["MLX","NVFP4","DFlash2"])
    precondition(quantized.usageID != service.usageID && quantized.name=="qwen4-35b-a3b-mlx-4bit")
    var card=service
    card.capabilities=["思考","text","TOOLS","视觉","图像","工具","视频","audio","reasoning","custom"]
    precondition(card.techniques==["OLLAMA","MLX","NVFP4","DFLASH2"])
    precondition(card.capabilityLabels==["文本","视觉","音频","视频","工具","思考","CUSTOM"])
    let gguf=LocalModel(backend:.gguf,name:"Llama-3.2-3B-Q4_K_M_Instruct")
    precondition(gguf.badges==["GGUF","Q4_K_M"] && gguf.title=="Llama-3.2 3B-Instruct")
    guard #available(macOS 15,*) else{return}
    let root=fm.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    let folder=root.appendingPathComponent("中文 模型")
    let runtime=root.appendingPathComponent("MLX")
    try fm.createDirectory(at:folder,withIntermediateDirectories:true)
    defer {try? fm.removeItem(at:root)}
    try fm.createDirectory(at:runtime.appendingPathComponent("bin"),withIntermediateDirectories:true)
    try fm.createSymbolicLink(atPath:runtime.appendingPathComponent("bin/python3.12").path,withDestinationPath:"/usr/bin/true")
    try Data("test".utf8).write(to:runtime.appendingPathComponent("server.py"))
    try Data(#"{"types":["llama"]}"#.utf8).write(to:runtime.appendingPathComponent("models.json"))
    func put(_ file:String,_ data:String="test") throws {
        try Data(data.utf8).write(to:folder.appendingPathComponent(file))
    }
    try put("config.json",#"{"model_type":"llama","max_position_embeddings":8192}"#)
    try put("tokenizer.json")
    try put("model.safetensors")
    let models=Catalog.files([folder.path],defaults:false)
    precondition(models.count==1 && models[0].backend == .mlx && models[0].maxContext==8192)
    func resolve()throws->MLXRuntime {try MLXRuntime.resolve(models[0],base:root)}
    func rejects(_ part:String) throws {
        do {_ = try resolve();preconditionFailure("unexpected successful resolution")}
        catch let e as Issue {precondition(e.message.contains(part),e.message)}
    }
    guard case .embedded=try resolve() else{preconditionFailure("did not prefer bundled MLX")}
    let project=root.appendingPathComponent("项目 A")
    let venv=project.appendingPathComponent(".venv")
    let tools=root.appendingPathComponent(".local/share/uv/tools")
    func entry(_ env:URL) throws -> URL {
        let bin=env.appendingPathComponent("bin")
        try fm.createDirectory(at:bin,withIntermediateDirectories:true)
        try Data("uv = test".utf8).write(to:env.appendingPathComponent("pyvenv.cfg"))
        let server=bin.appendingPathComponent("mlx_lm.server")
        try fm.createSymbolicLink(atPath:server.path,withDestinationPath:"/usr/bin/true")
        return server
    }
    let tool=try entry(tools.appendingPathComponent("mlx-lm"))
    let local=try entry(venv)
    func auto(_ env:[String:String])->String? {
        MLXRuntime.externalServer(environment:env,userHome:root)?.path
    }
    precondition(auto([:])==tool.path)
    precondition(auto(["VIRTUAL_ENV":venv.path])==local.path)
    precondition(auto(["UV_PROJECT_ENVIRONMENT":venv.path])==local.path)
    precondition(auto(["UV_TOOL_BIN_DIR":local.deletingLastPathComponent().path])==local.path)
    precondition(auto(["UV_PROJECT_ENVIRONMENT":".venv"])==tool.path)
    let custom=root.appendingPathComponent("custom/uv/tools")
    let other=try entry(custom.appendingPathComponent("mlx-lm"))
    precondition(auto(["UV_TOOL_DIR":custom.path])==other.path)
    let legacy=root.appendingPathComponent("legacy")
    let olderTool=try entry(legacy.appendingPathComponent("mlx_lm"))
    precondition(auto(["UV_TOOL_DIR":legacy.path])==olderTool.path)
    let pipx=try entry(legacy.appendingPathComponent("pipx/venvs/mlx-lm"))
    precondition(auto(["XDG_DATA_HOME":legacy.path])==pipx.path)
    let named=legacy.appendingPathComponent("venv")
    _=try entry(named)
    precondition(MLXRuntime.projectEnvironment(in:legacy)?.path==named.path)
    precondition(auto(["XDG_DATA_HOME":root.appendingPathComponent("custom").path])==other.path)
    precondition(MLXRuntime.projectEnvironment(in:project)?.path==venv.path)
    precondition(MLXRuntime.projectEnvironment(in:venv)?.path==venv.path)
    guard case .external(let chosen)=try MLXRuntime.resolve(models[0],base:root,preferredEnvironment:venv.path),
          chosen.path==local.path else{preconditionFailure("explicit MLX environment was ignored")}
    try fm.removeItem(at:local)
    precondition(auto(["VIRTUAL_ENV":venv.path])==tool.path)
    do {
        _ = try MLXRuntime.resolve(models[0],base:root,preferredEnvironment:venv.path)
        preconditionFailure("explicit missing environment fell back silently")
    }catch let e as Issue {precondition(e.message.contains("已失效"))}
    print("uv tool, XDG paths, project .venv, explicit selection and missing environment OK")
    try put("model.safetensors.index.json",#"{"weight_map":{"a":"model.safetensors","b":"model-2.safetensors"}}"#)
    try rejects("分卷")
    func scan()->[LocalModel]{ Catalog.files([folder.path],defaults:false) }
    precondition(scan().isEmpty)
    try put("model-2.safetensors")
    precondition(scan().first?.size==8)
    _ = try resolve()
    try fm.removeItem(at:folder.appendingPathComponent("model.safetensors.index.json"))
    try fm.removeItem(at:folder.appendingPathComponent("model.safetensors"))
    try fm.removeItem(at:folder.appendingPathComponent("model-2.safetensors"))
    try put("adapter.safetensors")
    precondition(scan().isEmpty)
    try put("model-00001-of-00002.safetensors")
    precondition(scan().isEmpty)
    try put("model-00002-of-00002.safetensors")
    precondition(scan().first?.size==8)
    try put("tokenizer.json","")
    precondition(scan().isEmpty)
    try put("tokenizer.json")
    try put("config.json",#"{"model_type":"unknown"}"#)
    try rejects("架构")
    try put("config.json",#"{"model_type":"llama","model_file":"custom.py"}"#)
    try rejects("架构")
    try put("tokenizer.json","")
    try rejects("分词器")
    try put("config.json","")
    try rejects("配置")
    print("MLX discovery, bundled priority, unsupported architecture, custom code and missing files OK")
    let manifest=folder.appendingPathComponent("manifests/registry.ollama.ai/library/q/latest")
    try fm.createDirectory(at:manifest.deletingLastPathComponent(),withIntermediateDirectories:true)
    let digest=String(repeating:"a",count:64)
    let layer:Object=["mediaType":"application/vnd.ollama.image.model","size":8,"digest":"sha256:"+digest]
    try JSONSerialization.data(withJSONObject:["layers":[layer]]).write(to:manifest)
    precondition(scan().isEmpty)
    try fm.createDirectory(at:folder.appendingPathComponent("blobs"),withIntermediateDirectories:true)
    try put("blobs/sha256-"+digest,"GGUFtest")
    try put("local-00001-of-00002.gguf","GGUFfirst")
    precondition(scan().count==1 && scan().first?.manifestDigest==Catalog.manifestDigest(manifest))
    let cached=scan().first!
    precondition(cached.verifiedRepository() != nil)
    try put("blobs/sha256-"+digest,"GGUF")
    precondition(cached.verifiedRepository()==nil)
    try put("blobs/sha256-"+digest,"GGUFtest")
    try put("local-00002-of-00002.gguf","GGUFsecond")
    let alias=root.appendingPathComponent("gguf")
    try fm.createSymbolicLink(at:alias,withDestinationURL:folder)
    let mixed=Catalog.files([folder.path,alias.path],defaults:false)
    precondition(mixed.count==2 && mixed.first{$0.backend == .gguf}?.size==19)
    print("Mixed Ollama and GGUF folders, missing weights, digest, shard sizes and aliases OK")
}
try checkMLXCatalog()
