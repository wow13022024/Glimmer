import Foundation

enum InferSSD {
    private static func root(_ env:[String:String],_ user:URL)->String {
        if let path=env["INFERSSD_HOME"],path.hasPrefix("/"),!path.contains("\0") {return path}
        return user.appendingPathComponent(".local/share/inferssd").path
    }
    static func models(_ env:[String:String],_ user:URL)->String {root(env,user)+"/models"}

    static func executable(_ env:[String:String],_ user:URL)->URL? {
        var search=env
        search["INFERSSD_BIN"]=env["INFERSSD_BIN"] ?? root(env,user)+"/current/bin/inferssd"
        search["PATH"]=([env["INFERSSD_BIN_DIR"],env["PATH"]].compactMap{$0}).joined(separator:":")
        guard let cli=AppleCLI.executable(.inferSSD,search,user),cli.lastPathComponent=="inferssd",
              !cli.pathComponents.contains(where:{["weights","prepared"].contains($0.lowercased())}) else{return nil}
        return cli
    }

    // docs/models/compatibility.md lists GGUF architectures. Draft heads and
    // embedding tables can use the same architecture as a standalone decoder.
    static func variant(_ gguf:LocalModel,_ runtime:URL)->LocalModel? {
        guard gguf.backend == .gguf,gguf.size>0,let arch=gguf.ggufArch,Catalog.inferSSDArchitectures.contains(arch),
              gguf.name.range(of:#"(?i)(?:^|[_. -])(?:dflash2?|dspark|draft(?:er)?|assistant|mtp|ple|embedding|reranker|adapter)(?:$|[_. -])"#,options:.regularExpression)==nil else{return nil}
        let url=URL(fileURLWithPath:gguf.path),bin=runtime.deletingLastPathComponent().path
        guard url.pathExtension.lowercased()=="gguf",url.deletingPathExtension().lastPathComponent==gguf.name,
              url.deletingLastPathComponent().resolvingSymlinksInPath().path != bin,
              url.resolvingSymlinksInPath().deletingLastPathComponent().path != bin else{return nil}
        return AppleCLI.variant(gguf,.inferSSD)
    }

    static func resolve(_ model:LocalModel,_ env:[String:String],_ user:URL,headers:Catalog.SwitchHeaders?=nil)throws->(LocalModel,URL) {
        guard let runtime=executable(env,user) else{throw Issue("找不到 InferSSD 引擎 请刷新模型列表")}
        guard model.backend == .inferSSD,model.size>0,!model.path.contains("\0"),
              let gguf=Catalog.inspectedGGUF(.init(backend:.gguf,name:model.name,path:model.path,size:model.size),headers:headers),
              let fresh=variant(gguf,runtime) else{throw Issue("InferSSD 模型文件已变化 请刷新列表")}
        return (fresh,runtime)
    }

    static func arguments(_ model:LocalModel,port:Int,context:Int,directory:URL,environment env:inout [String:String])->[String] {
        // The packaged launcher supplies its own engine descriptor. Keep launch
        // receipts, measurements and the disk prompt cache in the private session.
        env=env.filter{!["INFERSSD_","LLAMA_","GGML_","PYTHON","DYLD_","HF_TOKEN","HUGGING_FACE_HUB_TOKEN"].contains(where:$0.key.hasPrefix)}
        env["HOME"]=directory.path
        env["INFERSSD_HOME"]=directory.path
        env["PATH"]="/usr/bin:/bin:/usr/sbin:/sbin"
        env["PYTHONNOUSERSITE"]="1"
        env["PYTHONSAFEPATH"]="1"
        env["HF_HUB_OFFLINE"]="1"
        env["LLAMA_OFFLINE"]="1"
        env["LLAMA_API_KEY"]=UUID().uuidString+UUID().uuidString
        let filename=URL(fileURLWithPath:model.path).lastPathComponent
        if !filename.contains(",") {env["LLAMA_ARG_ALIAS"]=filename}
        return ["serve","-m",model.path,"--host","127.0.0.1","--port",String(port),
                "--context",String(min(context,model.maxContext ?? context)),"--draft-model","off"]
    }
}
