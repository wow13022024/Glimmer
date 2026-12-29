import Foundation

// URLSession may surface an NSURLError that doesn't bridge to Swift's URLError.
func listenerClosed(_ error:Error)->Bool {
    let failure=error as NSError
    return failure.domain==NSURLErrorDomain &&
        [NSURLErrorCannotConnectToHost,NSURLErrorNetworkConnectionLost].contains(failure.code)
}

// lsof reports the executable's resolved filename. Give disposable GGUFs a
// private name so a running Glimmer cannot mistake them for external engines.
func fixtureEngine() throws -> URL {
    let source=URL(fileURLWithPath:ProcessInfo.processInfo.environment["HALO_TEST_ENGINE"]!)
    let base=fm.temporaryDirectory.appendingPathComponent("glimmer-engine-"+UUID().uuidString)
    let lib=base.appendingPathComponent("lib/ollama")
    let probe=lib.appendingPathComponent("glimmer-probe")
    try fm.createDirectory(at:base,withIntermediateDirectories:false,attributes:[.posixPermissions:0o700])
    do {
        try fm.createDirectory(at:lib,withIntermediateDirectories:true)
        try fm.createSymbolicLink(at:base.appendingPathComponent("ollama"),withDestinationURL:source.appendingPathComponent("ollama"))
        try fm.createSymbolicLink(at:lib.appendingPathComponent("mlx_metal_v4"),withDestinationURL:source.appendingPathComponent("lib/ollama/mlx_metal_v4"))
        try fm.copyItem(at:source.appendingPathComponent("lib/ollama/llama-server").resolvingSymlinksInPath(),to:probe)
        try fm.createSymbolicLink(at:lib.appendingPathComponent("llama-server"),withDestinationURL:probe)
        guard EngineProcess.executable(.gguf,base:base,env:[:],home:base)?.resolvingSymlinksInPath()==probe.resolvingSymlinksInPath()
        else{throw Issue("Cannot isolate GGUF test engine")}
        return base
    }catch{
        try? fm.removeItem(at:base)
        throw error
    }
}
