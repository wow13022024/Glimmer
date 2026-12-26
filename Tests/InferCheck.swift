// Run with ModelLocations.swift for its GGUF fixture.
#if arch(arm64)
func checkInferSSD() throws {
    let user=fm.temporaryDirectory.resolvingSymlinksInPath().appendingPathComponent("Glimmer InferSSD "+UUID().uuidString)
    defer {try? fm.removeItem(at:user)}
    let root=user.appendingPathComponent(".local/share/inferssd")
    let cli=root.appendingPathComponent("current/bin/inferssd")
    let dir=root.appendingPathComponent("models")
    let first=dir.appendingPathComponent("Qwen4-35B-A3B-00001-of-00002.gguf")
    let last=dir.appendingPathComponent("Qwen4-35B-A3B-00002-of-00002.gguf")
    let draft=dir.appendingPathComponent("Qwen4-35B-A3B-DFlash2.gguf")
    try fm.createDirectory(at:cli.deletingLastPathComponent(),withIntermediateDirectories:true)
    try fm.createDirectory(at:dir,withIntermediateDirectories:true)
    try Data("fixture".utf8).write(to:cli)
    try fm.setAttributes([.posixPermissions:0o700],ofItemAtPath:cli.path)
    precondition(InferSSD.models([:],user)==dir.path)
    precondition(InferSSD.executable([:],user)==cli)
    try Data(ggufFixture("qwen4exp",title:"Qwen4 35B-A3B",split:(0,2),format:15).utf8).write(to:first)
    try Data(ggufFixture("",split:(1,2)).utf8).write(to:last)
    try Data(ggufFixture("qwen4exp").utf8).write(to:draft)
    try Data(ggufFixture("unknown").utf8).write(to:dir.appendingPathComponent("unknown.gguf"))
    let found=Catalog.files([],environment:[:],userHome:user,useIndex:false)
    let matches=found.filter{$0.backend == .inferSSD}
    precondition(matches.count==1 && matches[0].catalogPath==(first.path as NSString).standardizingPath)
    let model=matches[0]
    precondition(model.modelFormat=="GGUF" && model.modelName=="Qwen4 35B-A3B")
    func endpoint(_ name:String,_ port:Int=32001,_ engine:APIEngine? = .inferSSD)->LocalModel {
        LocalModel(backend:.compatible,name:name,servicePort:port,apiEngine:engine,serviceContext:4096)
    }
    let live=endpoint(first.lastPathComponent)
    let paths=[32001:(path:Optional(model.path),context:Optional(8192))]
    let paired=Catalog.fileServiceMatches(found,[live],properties:paths)
    precondition(paired.count==1 && paired[model.id]?.first?.serviceContext==8192)
    precondition(Catalog.fileServiceMatches(found,[live],properties:[32001:(nil,nil)]).isEmpty)
    precondition(Catalog.fileServiceMatches(found,[endpoint(model.path)],properties:[32001:(nil,nil)])[model.id]?.first?.serviceContext==4096)
    precondition(Catalog.fileServiceMatches(found,[endpoint(last.path)],properties:paths).isEmpty)
    precondition(Catalog.fileServiceMatches(found,[endpoint(model.path,32001,nil)],properties:paths).isEmpty)
    precondition(Catalog.fileServiceMatches(found,[live],properties:[32001:("/other/"+first.lastPathComponent,nil)]).isEmpty)
    let both=Catalog.fileServiceMatches(found,[live,endpoint("other",32002)],properties:[32001:(model.path,nil),32002:(model.path,nil)])
    precondition(both[model.id]?.count==2)
    let alias=dir.appendingPathComponent("shortcut.gguf")
    try fm.createSymbolicLink(at:alias,withDestinationURL:first)
    var copy=model
    copy.path=alias.path
    precondition(Catalog.fileServiceMatches([copy],[live],properties:paths)[copy.id]?.count==1)
    precondition(Catalog.fileServiceMatches([model,copy],[live],properties:paths).isEmpty)
    let headers=Catalog.SwitchHeaders()
    let (fresh,exe)=try InferSSD.resolve(model,[:],user,headers:headers)
    precondition(exe==cli && fresh.id==model.id)
    var env=["INFERSSD_RESOURCES":draft.path,"LLAMA_ARG_MODEL_URL":"bad","HF_TOKEN":"secret","PATH":dir.path]
    let args=InferSSD.arguments(fresh,port:31001,context:8192,directory:user,environment:&env)
    precondition(args==["serve","-m",model.path,"--host","127.0.0.1","--port","31001","--context","8192","--draft-model","off"])
    precondition(env["LLAMA_OFFLINE"]=="1" && env["LLAMA_API_KEY"]?.isEmpty==false && env["HOME"]==user.path)
    precondition(env["HF_TOKEN"]==nil && env["LLAMA_ARG_MODEL_URL"]==nil && env["INFERSSD_RESOURCES"]==nil)
    try fm.removeItem(at:last)
    precondition((try? InferSSD.resolve(model,[:],user,headers:headers))==nil)
    let rogue=dir.appendingPathComponent("inferssd")
    try fm.moveItem(at:cli,to:rogue)
    try fm.createSymbolicLink(at:cli,withDestinationURL:rogue)
    precondition(InferSSD.executable(["INFERSSD_BIN":rogue.path],user)==nil)
    print("InferSSD local launch, GGUF selection and shard revalidation OK")
}
try checkInferSSD()
#endif
